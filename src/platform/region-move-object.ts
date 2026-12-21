// The region move's steps inside a company's object (CompanyDO.regionMove;
// the admin side drives them: region-move.ts; research/eu-region.md
// "Moving"). The old copy, in its region now:
// - drain: it works on, but starts no cron runs or import pages (the hold
//   "draining"); answers what still runs (crons, import pages, objects of
//   deleted apps still to be wiped). Their reports reach it only before the
//   row says "moving", so this comes first;
// - freeze: the hold "frozen": every other call is refused from now on (and
//   after the switch: it is the old copy); its alarm taken off and kept;
//   the copies near visitors (APP_REGION's records, APP_COPIES) emptied, so
//   none names the old region; its apps' objects listed (region_move_object);
// - freeze-objects: each app object refuses everything but the move's reads
//   (AppHost.regionMove "out"), its alarm kept here;
// - export, counts: its own storage, a page at a time (region-move-storage.ts);
// - copy-objects, verify-objects: each app object's data into its copy in
//   the new region, through the app's own sandbox (the wrapper's move ops,
//   as a move to another company: app-runtime.ts MOVE_OPS_JS), page by
//   page, its counts checked; then again on both sides;
// - rearm-objects (after the switch): the new app objects' alarms;
// - abort (before the switch): the new copies wiped, the old objects and
//   this one as they were (their alarms back);
// - delete-old (a day after the switch at the earliest): the old app
//   objects' data and this object's own deleted; the holds stay (they
//   refuse whatever still finds them).
// The new copy: probe, import, counts, wipe (an abort), near (its copies'
// bookkeeping emptied, before the switch), rearm (after it).
//
// Every step can run again: what it did is recorded here (the record, the
// objects' list) before the answer.
import type { Env } from "./types";
import { REGION_MOVE_PREFIX, REGION_MOVE_STATE, REGION_MOVE_WAIT_MS, type CompanyRegion, type RegionMoveHold } from "./company-region";
import { REGION_MOVE_MARK, REGION_MOVE_TABLE, countsDiffer, emptyStorage, storageChecksum, storageCounts, storageExport, storageHasData, storageImport, storageSchema, type ChecksumCursor, type ImportStep, type MoveStorage, type StorageCounts, type StorageCursor } from "./region-move-storage";
import { BACKUP_LIMITS } from "../capabilities/hosting/app-scripts";
import { hostOp, hostStub, type AppHostStub } from "../capabilities/hosting/app-host";
import { MOVE_COUNTS_OP, MOVE_EXPORT_OP, MOVE_IMPORT_OP, OP_HEADER } from "../capabilities/hosting/runtime-api";
import type { AppEnv, HostSpec, SandboxCode } from "../capabilities/hosting/app-serve";
import type { CompanyApps } from "../capabilities/hosting/apps";
import { CRON_LIMITS } from "../capabilities/hosting/app-crons";
import { inTrash, trashData } from "./trash";
import { regionStub } from "../capabilities/hosting/app-region";
import { dropCopies, within } from "../capabilities/hosting/app-copies";

/** The record of a move, in the old object (its keys aren't copied). */
export const REGION_MOVE_RECORD = REGION_MOVE_PREFIX + "record";

export const OBJECT_MOVE = {
  /** One step's work at most (then it answers, and is asked again) */
  stepMs: 20_000,
  /** App objects one step freezes, re-arms or wipes at most */
  batch: 100,
  /** A page between two app objects (the wrapper caps it at 8 MB) */
  pageBytes: 2_000_000,
  /** A region told to forget the company has this long */
  regionMs: 2_000,
  /** A drain that hasn't ended by then is undone (its crons on again) */
  drainMaxMs: 30 * 60_000
};

export interface RegionMoveObjectHost {
  ctx: DurableObjectState;
  env: Env;
  /** This object's own region (its id's jurisdiction) */
  region: CompanyRegion | null;
  apps(): MoveApps;
  hasApps(): boolean;
  hold(): RegionMoveHold | null;
  setHold(hold: RegionMoveHold | null): Promise<void>;
  /** The company is in the trash (its apps answer as gone: not moved) */
  trashed(): boolean;
}

/** What the admin side keeps of a move (merged by "record"). */
export interface MoveRecord {
  moveId: string;
  to: CompanyRegion;
  startedAt: number;
  frozenAt?: number;
  /** The old object's alarm when it froze */
  alarm?: number | null;
  near?: { regions: number; errors: string[] };
  [k: string]: unknown;
}

type ObjectRow = {
  id: number;
  app: string;
  env: AppEnv;
  cls: string;
  name: string;
  incarnation: string;
  app_key: string;
  status: string;
  alarm_at: number | null;
  cursor: string | null;
  note: string | null;
};

const OBJECTS_SQL = `CREATE TABLE IF NOT EXISTS ${REGION_MOVE_TABLE} (
  id INTEGER PRIMARY KEY,
  app TEXT NOT NULL, env TEXT NOT NULL, cls TEXT NOT NULL, name TEXT NOT NULL,
  incarnation TEXT NOT NULL, app_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'listed',
  alarm_at INTEGER, cursor TEXT, counts TEXT, note TEXT,
  UNIQUE (app, env, cls, name)
)`;

export type Answer = Record<string, unknown>;

function storageOf(ctx: DurableObjectState): MoveStorage {
  const st = ctx.storage as any;
  return {
    sql: st.sql,
    list: (o) => st.list(o),
    put: (e) => st.put(e),
    get: (k) => st.get(k),
    deleteAll: () => st.deleteAll(),
    transactionSync: (fn) => st.transactionSync(fn)
  };
}

const said = (e: unknown) => String((e as Error)?.message || e).slice(0, 400);

/** One step (CompanyDO.regionMove). Throws on what the admin side must see
 *  as an error; an answer with `error` is a refusal that changed nothing. */
export async function regionMoveStep(h: RegionMoveObjectHost, op: string, input: Record<string, any>): Promise<Answer> {
  const st = storageOf(h.ctx);
  const sql = h.ctx.storage.sql;
  const companyId = String(input.companyId);
  const moveId = String(input.moveId || "");
  const record = async () => ((await h.ctx.storage.get(REGION_MOVE_RECORD)) as MoveRecord | undefined) ?? null;
  const saveRecord = (r: MoveRecord) => h.ctx.storage.put(REGION_MOVE_RECORD, r);
  const hold = h.hold();
  const ours = (r: MoveRecord | null) => !!r && r.moveId === moveId;
  const hasTable = () => sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", REGION_MOVE_TABLE).toArray().length > 0;
  /** The objects' rows (where: a condition, " LIMIT ?" at its end at most) */
  const rows = (where = "1", ...b: unknown[]) => {
    if (!hasTable()) return [] as ObjectRow[];
    const limit = where.endsWith(" LIMIT ?");
    const cond = limit ? where.slice(0, -" LIMIT ?".length) : where;
    return sql.exec(`SELECT * FROM ${REGION_MOVE_TABLE} WHERE ${cond} ORDER BY id${limit ? " LIMIT ?" : ""}`, ...b).toArray() as unknown as ObjectRow[];
  };
  const byStatus = () => {
    const out: Record<string, number> = {};
    for (const r of rows()) out[r.status] = (out[r.status] || 0) + 1;
    return out;
  };
  /** The drain undone: no hold, no record, its alarm at once (what came due) */
  const undoDrain = async () => {
    await h.ctx.storage.delete(REGION_MOVE_RECORD);
    await h.setHold(null);
    await h.ctx.storage.setAlarm(Date.now() + 1000);
  };

  switch (op) {
    // ---------- Either copy ----------
    case "probe": {
      const id = h.ctx.id as { jurisdiction?: string; name?: string };
      return {
        jurisdiction: id.jurisdiction ?? null,
        region: h.region,
        stored: ((await h.ctx.storage.get("companyId")) as string | undefined) ?? null,
        data: await storageHasData(st),
        mark: ((await h.ctx.storage.get(REGION_MOVE_MARK)) as string | undefined) ?? null,
        hold: hold,
        alarm: await h.ctx.storage.getAlarm()
      };
    }
    case "counts":
      return { counts: await storageCounts(st) };
    case "checksum":
      return (await storageChecksum(st, (input.cursor as ChecksumCursor | null) ?? null)) as unknown as Answer;

    // ---------- The old copy ----------
    case "status":
      return { hold, record: await record(), objects: byStatus() };
    case "record": {
      const r = await record();
      if (!ours(r)) return { error: "No move with this id here." };
      if (input.set && typeof input.set === "object") {
        const next = { ...r!, ...input.set, moveId: r!.moveId, to: r!.to, startedAt: r!.startedAt };
        await saveRecord(next);
        return { record: next };
      }
      return { record: r };
    }
    case "sizes": {
      const apps = h.hasApps() ? h.apps() : null;
      const objects = apps ? (sql.exec("SELECT app, env, COUNT(*) AS objects, SUM(bytes) AS bytes FROM app_object GROUP BY app, env ORDER BY app, env").toArray() as Answer[]) : [];
      // Each kind of object once: can the move copy it (a version with its class)?
      const cannot: string[] = [];
      if (apps) {
        const kinds = sql.exec("SELECT app, env, cls, MIN(name) AS name, incarnation FROM app_object GROUP BY app, env, cls, incarnation").toArray() as any[];
        for (const k of kinds) {
          const got = await apps.spec({ app: String(k.app), env: k.env, cls: String(k.cls), name: String(k.name), incarnation: String(k.incarnation) }).catch((e) => ({ error: said(e) }));
          if ("error" in got) cannot.push(got.error);
        }
      }
      const check = apps ? apps.check() : { blockers: [] as string[], cronRuns: 0, importPages: 0, sweeps: 0 };
      if (h.trashed()) check.blockers.push("The company is in the trash: restore it first, or let it go.");
      // One app object's copy there, asked from inside (nothing written)
      let hostProbe: Answer | null = null;
      const first = apps ? (sql.exec("SELECT app, env, cls, name, incarnation FROM app_object LIMIT 1").toArray()[0] as any) : null;
      const key = first ? apps!.key(String(first.app), String(first.incarnation)) : null;
      if (first && key && input.to) hostProbe = await newHost(h.env, companyId, { app_key: key, env: first.env, cls: String(first.cls), name: String(first.name) }, input.to as CompanyRegion).regionMove("probe");
      return { counts: await storageCounts(st), objects, cannot, hostProbe, ...check };
    }
    case "drain": {
      const r = await record();
      if (hold && !(hold.state === "draining" && ours(r))) return { error: `A move is on already (${hold.state}${r ? ", " + r.moveId : ""}).` };
      if (!hold) {
        if (h.trashed()) return { error: "The company is in the trash." };
        const to = input.to as CompanyRegion;
        if (to !== "eu" || h.region === to) return { error: `Can't move this object to ${JSON.stringify(to)}.` };
        // What stops a move stops it before anything changes (its crons go on)
        const first = h.hasApps() ? h.apps().check() : null;
        if (first?.blockers.length) return { error: first.blockers.join(" ") };
        if (first?.restorePoints.length && input.dropRestorePoints !== true) return { error: restorePointsText(first.restorePoints) };
        await saveRecord({ moveId, to, startedAt: Date.now() });
        await h.setHold({ state: "draining", to, moveId });
      }
      const apps = h.hasApps() ? h.apps() : null;
      // Objects of deleted apps: swept now (here they are in the old region)
      if (apps) h.ctx.waitUntil(apps.sweep().catch((e: unknown) => console.error("region move: sweep", said(e))));
      const check = apps ? apps.check() : { blockers: [], cronRuns: 0, importPages: 0, sweeps: 0, restorePoints: [] };
      const ready = !check.blockers.length && !check.cronRuns && !check.importPages && !check.sweeps;
      // Not drained in time (or something now stops the move): undone, so
      // the company's crons don't stay off with nobody watching
      const since = (await record())?.startedAt ?? Date.now();
      if (!ready && (check.blockers.length || Date.now() - since > OBJECT_MOVE.drainMaxMs)) {
        await undoDrain();
        return { ...check, ready: false, error: `${check.blockers.length ? check.blockers.join(" ") : `Not drained within ${OBJECT_MOVE.drainMaxMs / 60_000} minutes`}: the drain is undone (crons and imports on again). Run the move again later.` };
      }
      return { ...check, ready };
    }
    case "freeze": {
      const r = await record();
      if (!ours(r) || !hold) return { error: "This move didn't drain this object first." };
      if (hold.state === "draining") {
        const apps = h.hasApps() ? h.apps() : null;
        const check = apps ? apps.check() : { blockers: [], cronRuns: 0, importPages: 0, sweeps: 0 };
        if (check.blockers.length || check.cronRuns || check.importPages || check.sweeps) return { error: "Still draining.", ...check };
        // The objects to copy, before anything refuses
        sql.exec(OBJECTS_SQL);
        if (apps) {
          const keys = new Map<string, string | null>();
          for (const o of sql.exec("SELECT app, env, cls, name, incarnation FROM app_object").toArray() as any[]) {
            const k = `${o.app}\n${o.incarnation}`;
            if (!keys.has(k)) keys.set(k, apps.key(String(o.app), String(o.incarnation)));
            const key = keys.get(k);
            sql.exec(`INSERT OR IGNORE INTO ${REGION_MOVE_TABLE} (app, env, cls, name, incarnation, app_key, status, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, o.app, o.env, o.cls, o.name, o.incarnation, key ?? o.app, key ? "listed" : "skip", key ? null : "a deleted app's object: not copied");
          }
        }
        const alarm = (await h.ctx.storage.getAlarm()) ?? null;
        await saveRecord({ ...r!, frozenAt: Date.now(), alarm });
        await h.setHold({ ...hold, state: "frozen" });
        await h.ctx.storage.deleteAlarm();
      }
      // The copies near visitors: nothing of the old region stays there
      // (again on each try: a region that didn't answer)
      const regions = (() => {
        try {
          return (sql.exec("SELECT DISTINCT region FROM app_region").toArray() as any[]).map((x) => String(x.region));
        } catch {
          return [] as string[];
        }
      })();
      const errors: string[] = [];
      await Promise.all(
        regions.map(async (region) => {
          try {
            await within(regionStub(h.env, companyId, region).forget(), OBJECT_MOVE.regionMs);
          } catch (e) {
            errors.push(`${region}: ${said(e)}`);
          }
        })
      );
      await dropCopies(h.env, companyId).catch((e) => errors.push(`copies: ${said(e)}`));
      const now = (await record())!;
      await saveRecord({ ...now, near: { regions: regions.length, errors } });
      return { ok: true, objects: byStatus(), near: { regions: regions.length, errors } };
    }
    case "freeze-objects": {
      if (hold?.state !== "frozen" || !ours(await record())) return { error: "Not frozen for this move." };
      const end = Date.now() + OBJECT_MOVE.stepMs;
      let busy = 0;
      for (const o of rows("status = 'listed' LIMIT ?", OBJECT_MOVE.batch)) {
        if (Date.now() > end) break;
        const out = (await oldHost(h.env, companyId, o).regionMove("out", { to: hold.to })) as { alarm?: number | null; busy?: number };
        sql.exec(`UPDATE ${REGION_MOVE_TABLE} SET alarm_at = ? WHERE id = ?`, out.alarm ?? null, o.id);
        if (out.busy) {
          busy++;
          sql.exec(`UPDATE ${REGION_MOVE_TABLE} SET note = ? WHERE id = ?`, `busy with ${out.busy} request(s): asked again`, o.id);
          continue;
        }
        sql.exec(`UPDATE ${REGION_MOVE_TABLE} SET status = 'out', note = NULL WHERE id = ?`, o.id);
      }
      return { left: rows("status = 'listed'").length, busy, objects: byStatus() };
    }
    case "export": {
      if (hold?.state !== "frozen" || !ours(await record())) return { error: "Not frozen for this move." };
      if (!input.cursor) return storageSchema(st) as unknown as Answer;
      return (await storageExport(st, input.cursor as StorageCursor, Number(input.maxBytes) || undefined)) as unknown as Answer;
    }
    case "copy-objects": {
      if (hold?.state !== "frozen" || !ours(await record())) return { error: "Not frozen for this move." };
      if (rows("status = 'listed'").length) return { error: "Not every app object is frozen yet." };
      const end = Date.now() + Math.min(Number(input.maxMs) || OBJECT_MOVE.stepMs, OBJECT_MOVE.stepMs);
      const errors: string[] = [];
      for (const o of rows("status = 'out'")) {
        if (Date.now() > end) break;
        const got = await h.apps().spec(o);
        if ("error" in got) {
          errors.push(got.error);
          sql.exec(`UPDATE ${REGION_MOVE_TABLE} SET note = ? WHERE id = ?`, got.error, o.id);
          break;
        }
        const port = hostPort(h.env, got.spec, got.code, hold.to);
        let c = o.cursor ? (JSON.parse(o.cursor) as ObjectCursor) : null;
        try {
          const r = await copyHostObject(port, c, end, (next) => {
            c = next;
            sql.exec(`UPDATE ${REGION_MOVE_TABLE} SET cursor = ? WHERE id = ?`, JSON.stringify(next), o.id);
          });
          if (r.done) sql.exec(`UPDATE ${REGION_MOVE_TABLE} SET status = 'copied', cursor = NULL, counts = ?, note = NULL WHERE id = ?`, JSON.stringify(r.counts), o.id);
        } catch (e) {
          // From its start again next time (its import begins by emptying it)
          const why = `${o.app} ${o.env} ${o.cls} "${o.name}": ${said(e)}`;
          errors.push(why);
          sql.exec(`UPDATE ${REGION_MOVE_TABLE} SET cursor = NULL, note = ? WHERE id = ?`, why, o.id);
          break;
        }
      }
      return { left: rows("status = 'out'").length, errors, objects: byStatus() };
    }
    case "verify-objects": {
      if (hold?.state !== "frozen" || !ours(await record())) return { error: "Not frozen for this move." };
      const end = Date.now() + OBJECT_MOVE.stepMs;
      const differ: string[] = [];
      for (const o of rows("status = 'copied'")) {
        if (Date.now() > end) break;
        const got = await h.apps().spec(o);
        if ("error" in got) return { error: got.error };
        const port = hostPort(h.env, got.spec, got.code, hold.to);
        const [a, b] = await Promise.all([port.counts("old"), port.counts("new")]);
        const d = countsDiffer(a, b);
        if (d.length) {
          differ.push(`${o.app} ${o.env} ${o.cls} "${o.name}": ${d.join("; ")}`);
          // Copied again from its start
          sql.exec(`UPDATE ${REGION_MOVE_TABLE} SET status = 'out', cursor = NULL, note = ? WHERE id = ?`, d.join("; ").slice(0, 400), o.id);
        } else sql.exec(`UPDATE ${REGION_MOVE_TABLE} SET status = 'verified' WHERE id = ?`, o.id);
      }
      return { left: rows("status = 'copied'").length, differ, objects: byStatus() };
    }
    case "switched": {
      const r = await record();
      if (!ours(r) || !hold) return { error: "No move with this id here." };
      if (hold.state === "frozen") {
        await saveRecord({ ...r!, switchedAt: Number(input.at) || Date.now() });
        await h.setHold({ ...hold, state: "moved" });
      }
      return { ok: true };
    }
    case "rearm-objects": {
      if (hold?.state !== "moved" || !ours(await record())) return { error: "Not moved by this move." };
      const end = Date.now() + OBJECT_MOVE.stepMs;
      for (const o of rows("status = 'verified' LIMIT ?", OBJECT_MOVE.batch)) {
        if (Date.now() > end) break;
        const r = (await newHost(h.env, companyId, o, hold.to).regionMove("arm", { alarm: o.alarm_at })) as { error?: string };
        if (r.error) return { error: `${o.app} ${o.cls} "${o.name}": ${r.error}` };
        sql.exec(`UPDATE ${REGION_MOVE_TABLE} SET status = 'armed' WHERE id = ?`, o.id);
      }
      return { left: rows("status = 'verified'").length, objects: byStatus() };
    }
    case "abort": {
      const r = await record();
      if (!hold) return { ok: true, left: 0, objects: {} };
      if (!ours(r)) return { error: "Another move holds this object." };
      if (hold.state === "moved") return { error: "Moved already: the switch can't be undone here." };
      const end = Date.now() + OBJECT_MOVE.stepMs;
      for (const o of rows("status NOT IN ('back', 'skip') LIMIT ?", OBJECT_MOVE.batch)) {
        if (Date.now() > end) break;
        // The new copy goes (nothing reaches it: the row says moving), its
        // row in app_host_object too; the old one is as before (its alarm:
        // the one kept here, else the one it kept itself)
        const copy = newHost(h.env, companyId, o, hold.to);
        await copy.regionMove("wipe");
        const id = (copy as unknown as { id?: { toString(): string } }).id?.toString();
        if (id) await h.env.DB?.prepare("DELETE FROM app_host_object WHERE object_id = ?").bind(id).run().catch(() => null);
        await oldHost(h.env, companyId, o).regionMove("arm", { alarm: o.alarm_at });
        sql.exec(`UPDATE ${REGION_MOVE_TABLE} SET status = 'back' WHERE id = ?`, o.id);
      }
      const left = rows("status NOT IN ('back', 'skip')").length;
      if (left) return { left, objects: byStatus() };
      if (hasTable()) sql.exec(`DROP TABLE ${REGION_MOVE_TABLE}`);
      // Its alarm at once: the handler runs what came due meanwhile (crons
      // the drain held back) and sets the next
      await undoDrain();
      return { ok: true, left: 0 };
    }
    case "delete-old": {
      const r = await record();
      if (hold?.state !== "moved" || !ours(r)) return { error: "Not moved by this move." };
      const end = Date.now() + OBJECT_MOVE.stepMs;
      for (const o of rows("status NOT IN ('deleted', 'skip') LIMIT ?", OBJECT_MOVE.batch)) {
        if (Date.now() > end) break;
        // (its mark stays: it refuses whatever still finds it)
        await oldHost(h.env, companyId, o).regionMove("wipe");
        sql.exec(`UPDATE ${REGION_MOVE_TABLE} SET status = 'deleted' WHERE id = ?`, o.id);
      }
      const left = rows("status NOT IN ('deleted', 'skip')").length;
      if (left) return { left, objects: byStatus() };
      // This object's own data; its hold and the record stay
      const keep = { ...r!, deletedAt: Date.now() };
      await emptyStorage(st);
      await h.ctx.storage.put({ [REGION_MOVE_RECORD]: keep });
      await h.setHold(hold);
      await h.ctx.storage.deleteAlarm();
      return { ok: true, left: 0 };
    }

    // ---------- The new copy ----------
    case "import":
      if (h.region !== input.to) return { error: `This object is in the ${h.region ?? "default"} region, not ${input.to}.` };
      if (hold) return { error: "This object holds a move of its own: not a new copy." };
      return (await storageImport(st, { ...(input.step as ImportStep), moveId })) as unknown as Answer;
    case "wipe": {
      if (h.region !== input.to) return { error: `This object is in the ${h.region ?? "default"} region, not ${input.to}.` };
      const mark = (await h.ctx.storage.get(REGION_MOVE_MARK)) as string | undefined;
      if (mark !== moveId && (await storageHasData(st))) return { error: "The new object holds data that isn't this move's: left as it is." };
      await emptyStorage(st);
      return { ok: true };
    }
    case "near": {
      // Before the switch: its copies' bookkeeping starts empty (the
      // regions and KV were emptied at the freeze)
      if (h.region !== input.to || (await h.ctx.storage.get(REGION_MOVE_MARK)) !== moveId) return { error: "Not this move's new copy." };
      // app_near keeps each record's number, one up with no stamp: the new
      // object's next record is newer than any a region still holds from
      // the old one (a region that didn't hear the forget, a push that came
      // after it), so a region takes the new one at its next ask. The
      // restore points stayed in the old app objects: none here
      for (const q of ["DELETE FROM app_region", "DELETE FROM app_near_owed", "DELETE FROM app_code_old", "UPDATE app_near SET n = n + 1, stamp = '', code = NULL, files = NULL", "UPDATE app_script_run SET backup_id = NULL WHERE backup_id IS NOT NULL"]) {
        try {
          sql.exec(q);
        } catch {
          // (no such table: no apps near visitors)
        }
      }
      return { ok: true };
    }
    case "rearm": {
      if (h.region !== input.to) return { error: "Not the new copy." };
      const mark = (await h.ctx.storage.get(REGION_MOVE_MARK)) as string | undefined;
      if (mark && mark !== moveId) return { error: "Another move's copy." };
      await h.ctx.storage.delete(REGION_MOVE_MARK);
      // Its alarm (the crons, held writes, mail counts, the trash): the
      // handler runs what is due and sets the next. In a minute: isolates
      // may say "moving" that long after the switch (the list's age)
      const want = Date.now() + Number(input.inMs ?? REGION_MOVE_WAIT_MS);
      const cur = await h.ctx.storage.getAlarm();
      if (cur === null || cur > want) await h.ctx.storage.setAlarm(want);
      return { ok: true, alarm: await h.ctx.storage.getAlarm() };
    }
  }
  return { error: `Unknown step ${op}.` };
}

// ---------- The company's apps ----------

/** What the move asks of the company's apps (CompanyApps). */
export interface MoveApps {
  /** One app object's spec and the code its export and import run with */
  spec(o: { app: string; env: AppEnv; cls: string; name: string; incarnation: string }): Promise<{ spec: HostSpec; code: SandboxCode } | { error: string }>;
  /** The key in its AppHosts' names (HostRef.key); null: the app is gone */
  key(app: string, incarnation: string): string | null;
  /** What stops a move (sentences), and what still runs */
  check(now?: number): { blockers: string[]; cronRuns: number; importPages: number; sweeps: number; restorePoints: RestorePoint[] };
  /** Objects of deleted apps wiped now (in the old region) */
  sweep(): Promise<unknown>;
}

/** A production script run whose restore point can still be put back */
export interface RestorePoint {
  app: string;
  run: string;
  startedAt: string;
}

/** Restore points live in the app's database next to its tables
 *  (_openpolsia_backup*), which the wrapper's move ops don't copy: after the
 *  move they can't be put back. */
export function restorePointsText(points: RestorePoint[]): string {
  return `${points.length} restore point(s) of production scripts can still be put back (${points
    .slice(0, 5)
    .map((p) => `${p.app}: run ${p.run} of ${p.startedAt}`)
    .join("; ")}); the move doesn't copy them, so after it they can't. Wait until they are ${BACKUP_LIMITS.maxAgeDays} days old, or move anyway with dropRestorePoints (the script's --drop-restore-points).`;
}

/** CompanyApps' own members the move reads (TypeScript-private there; this
 *  code is in the Worker's second part, so the first part stays as small:
 *  check:region-move checks these names are still in apps.ts). */
interface AppsInside {
  sql: SqlStorage;
  o: { companyId(): Promise<string> };
  moveOut: { moving: Map<string, number>; isMoving(name: string): boolean; jobNextAt(): number | null };
  app(name: string): any;
  version(id: string | null): any;
  metaOf(v: any): { classes: string[] };
  specFor(a: any, env: AppEnv, v: any, cls: string, name: string): Promise<HostSpec>;
  sandboxCode(name: string, env: AppEnv, v: any, companyId: string): Promise<SandboxCode>;
}

export function moveApps(apps: CompanyApps): MoveApps {
  const x = apps as unknown as AppsInside;
  /** The app of an incarnation: live, or in the trash (its versions stay) */
  const appOf = (name: string, incarnation: string) => {
    const a = x.app(name);
    if (a && a.created_at === incarnation) return a;
    const t = inTrash(x.sql, "app", name);
    const row = t ? (trashData(t).row as any) : undefined;
    return row && row.created_at === incarnation ? row : undefined;
  };
  const one = (q: string, ...b: unknown[]) => {
    try {
      return Number((x.sql.exec(q, ...b).toArray()[0] as any)?.n) || 0;
    } catch {
      return 0;
    }
  };
  return {
    async spec(o) {
      const a = appOf(o.app, o.incarnation);
      if (!a) return { error: `${o.app}: its objects belong to a deleted app (still to be swept).` };
      // The version of its environment, else of the other one, that has its class
      const pick = (id: string | null) => {
        const v = x.version(id);
        return v && v.kind === "worker" && x.metaOf(v).classes.includes(o.cls) ? v : undefined;
      };
      const v = o.env === "preview" ? (pick(a.preview_version) ?? pick(a.production_version)) : (pick(a.production_version) ?? pick(a.preview_version));
      if (!v) return { error: `${o.app} (${o.env}): no version with the class ${o.cls} to copy ${o.cls} "${o.name}" with.` };
      return { spec: await x.specFor(a, o.env, v, o.cls, o.name), code: await x.sandboxCode(a.name, o.env, v, await x.o.companyId()) };
    },
    sweep: () => apps.sweepObjects(),
    key(app, incarnation) {
      const a = appOf(app, incarnation);
      return a ? a.facet_key || a.name : null;
    },
    check(now = Date.now()) {
      const blockers: string[] = [];
      const retired = one("SELECT COUNT(*) AS n FROM app_db_move WHERE retired_facet IS NOT NULL AND retired_deleted_at IS NULL");
      if (retired) blockers.push(`${retired} old database copies (retired facets of the company object) aren't deleted yet: the move doesn't copy them. Wait until they are (sweepRetiredFacets).`);
      const moving = [...x.moveOut.moving.keys()].filter((name) => x.moveOut.isMoving(name));
      if (moving.length || x.moveOut.jobNextAt() != null) blockers.push(`An app is moving to another company (${moving.join(", ") || "a background move"}): wait until it is done.`);
      let restorePoints: RestorePoint[] = [];
      try {
        restorePoints = (x.sql
          .exec("SELECT app, id, started_at FROM app_script_run WHERE env = 'production' AND ok = 1 AND backup_id IS NOT NULL AND restored_at IS NULL AND started_at > ? ORDER BY started_at DESC", new Date(now - BACKUP_LIMITS.maxAgeDays * 86400_000).toISOString())
          .toArray() as any[]).map((r) => ({ app: String(r.app), run: String(r.id), startedAt: String(r.started_at) }));
      } catch {
        // (no scripts ever ran)
      }
      return {
        blockers,
        restorePoints,
        cronRuns: one("SELECT COUNT(*) AS n FROM app_cron_run WHERE ok IS NULL AND started_at > ?", now - CRON_LIMITS.timeoutMs - CRON_LIMITS.graceMs),
        importPages: one("SELECT COUNT(*) AS n FROM app_import_page WHERE lease IS NOT NULL AND lease_until > ?", now),
        sweeps: one("SELECT COUNT(*) AS n FROM app_object_sweep")
      };
    }
  };
}

/** CompanyDO's own members the move uses (private there, as above). */
interface CompanyInside {
  ctx: DurableObjectState;
  env: Env;
  region(): CompanyRegion | undefined;
  apps: CompanyApps;
  hasApps(): boolean;
  inTrash(): boolean;
  moveHold: RegionMoveHold | null | undefined;
  moveHoldAlarmGone: boolean;
}

/** CompanyDO.regionMove: a step in the company's object (after its gate). */
export function companyRegionMove(company: unknown, op: string, input: Record<string, any>): Promise<Answer> {
  const c = company as CompanyInside;
  return regionMoveStep(
    {
      ctx: c.ctx,
      env: c.env,
      region: c.region() ?? null,
      apps: () => moveApps(c.apps),
      hasApps: () => c.hasApps(),
      hold: () => c.moveHold ?? null,
      setHold: async (hold) => {
        if (hold) await c.ctx.storage.put(REGION_MOVE_STATE, hold);
        else await c.ctx.storage.delete(REGION_MOVE_STATE);
        c.moveHold = hold;
        c.moveHoldAlarmGone = false;
      },
      trashed: () => c.inTrash()
    },
    op,
    input
  );
}

// ---------- One app object ----------

/** Where one app object's copy stands (kept between steps). */
export interface ObjectCursor {
  /** The export's cursor; null: the rows and keys are all in */
  x: unknown;
  others: unknown;
  seq: unknown;
}

/** The two sides of one app object: the old copy (its export and counts)
 *  and the new (its import and counts; it learns who it is from the
 *  import's spec, without asking the company object: AppHost.op's copy). */
export interface HostPort {
  exportPage(cursor: unknown): Promise<any>;
  importStep(body: Record<string, unknown>): Promise<any>;
  counts(side: "old" | "new"): Promise<StorageCounts>;
}

/** One app object copied, from where its cursor stands (null: from its
 *  start, which empties the new copy first) until done or the deadline.
 *  save: each page's new cursor, after the page is in. Throws on an error
 *  (the caller starts it over: a page may be in twice otherwise). done:
 *  the counts on both sides agree. */
export async function copyHostObject(p: HostPort, cursor: ObjectCursor | null, deadline: number, save: (c: ObjectCursor) => void): Promise<{ done: boolean; counts?: StorageCounts }> {
  let c = cursor;
  if (!c) {
    await p.importStep({ phase: "begin" });
    const first = await p.exportPage(null);
    await p.importStep({ phase: "tables", tables: first.schema.tables });
    c = { x: first.cursor, others: first.schema.others, seq: first.schema.seq };
    save(c);
  }
  while (c.x && Date.now() < deadline) {
    const page = await p.exportPage(c.x);
    if (page.rows?.length) await p.importStep({ phase: "rows", rows: page.rows });
    if (page.kv?.length) await p.importStep({ phase: "kv", kv: page.kv });
    c = { ...c, x: page.cursor ?? null };
    save(c);
  }
  if (c.x) return { done: false };
  const fin = await p.importStep({ phase: "finish", others: c.others, seq: c.seq });
  const old = await p.counts("old");
  const got: StorageCounts = { tables: fin.tables, kv: fin.kv };
  const d = countsDiffer(old, got);
  if (d.length) throw new Error(`the copy's counts differ: ${d.join("; ")}`);
  return { done: true, counts: got };
}

/** The old copy of one app object (by its row: no spec needed). */
function oldHost(env: Env, companyId: string, o: Pick<ObjectRow, "app_key" | "env" | "cls" | "name">): AppHostStub {
  return hostStub(env, { companyId, key: o.app_key, env: o.env }, o.cls, o.name);
}
function newHost(env: Env, companyId: string, o: Pick<ObjectRow, "app_key" | "env" | "cls" | "name">, to: CompanyRegion): AppHostStub {
  return hostStub(env, { companyId, key: o.app_key, env: o.env, region: to }, o.cls, o.name);
}

/** The two AppHosts of one object, each run with the app's sandbox (its
 *  code given: the company object is moving, nobody else may be asked). */
function hostPort(env: Env, spec: HostSpec, code: SandboxCode, to: CompanyRegion): HostPort {
  const oldSpec: HostSpec = { ...spec };
  delete (oldSpec as { region?: string }).region;
  const newSpec: HostSpec = { ...spec, region: to };
  const from = hostStub(env, oldSpec, spec.cls, spec.name);
  const into = hostStub(env, newSpec, spec.cls, spec.name);
  const ask = async (stub: AppHostStub, s: HostSpec, op: string, body: unknown, copy = false) => {
    const req = new Request("https://openpolsia.internal/__openpolsia/region-move", { method: "POST", headers: { [OP_HEADER]: op, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const res = await hostOp(stub, s, req, { code, copy });
    const text = await res.text();
    let out: any = null;
    try {
      out = JSON.parse(text);
    } catch {}
    if (!out || out.ok !== true) throw new Error(out?.error ? String(out.error).replace(/^NO_MOVE: /, "").slice(0, 400) : `HTTP ${res.status} ${text.slice(0, 200)}`);
    return out;
  };
  return {
    exportPage: (cursor) => ask(from, oldSpec, MOVE_EXPORT_OP, cursor ? { cursor, maxBytes: OBJECT_MOVE.pageBytes } : {}),
    importStep: (body) => ask(into, newSpec, MOVE_IMPORT_OP, body, true),
    counts: async (side) => {
      const out = await (side === "old" ? ask(from, oldSpec, MOVE_COUNTS_OP, {}) : ask(into, newSpec, MOVE_COUNTS_OP, {}));
      return { tables: out.tables, kv: out.kv };
    }
  };
}
