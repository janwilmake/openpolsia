// The file index's ops that only the crons, cleanups and tools ask for
// (range, rangeTotal, forgetPrefix, fix, recount; file-index.ts), and the
// admin's backfill and check of file_total: they come with the Worker's
// second part (late-part.ts); serving an app needs none.

import { one, prefixEnd, type FileIndexDoor, type FileIndexOp, type FileTotals, type LocalFileRows, type RecountAnswer } from "./file-index";
import { companyDo } from "../../platform/company-region";

/** The ops on the DO's rows that LocalFileRows.run leaves to this part. */
export function coldLocal(rows: LocalFileRows, op: FileIndexOp): unknown {
  const sql = rows.sql;
  switch (op.op) {
    case "range":
      return rows.range(op.from, op.to, op.limit, op.after);
    case "rangeTotal": {
      const r = one(sql, "SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM file_object WHERE key >= ? AND key < ?", op.from, op.to);
      return { files: Number(r?.n) || 0, bytes: Number(r?.b) || 0 };
    }
    case "forgetPrefix": {
      const keys = [...sql.exec("SELECT key FROM file_object WHERE key >= ? AND key < ? AND updated_at <= ?", op.prefix, prefixEnd(op.prefix), op.until)].map((r) => String(r.key));
      for (const k of keys) rows.drop(k);
      return null;
    }
    case "fix":
      for (const f of op.fixes) {
        const now = rows.get(f.key);
        if ("add" in f) {
          if (!now) rows.set({ key: f.key, size: f.add, ver: "reconciled", updated_at: op.at });
        } else if (now && now.updated_at === f.was) {
          if (f.size === null) rows.drop(f.key);
          else rows.set({ ...now, size: f.size, updated_at: op.at });
        }
      }
      return null;
    case "recount": {
      const last = one(sql, "SELECT counted_at FROM file_sum WHERE id = 1")?.counted_at;
      if (op.minAgeMs && typeof last === "string" && Date.parse(op.at) - Date.parse(last) < op.minAgeMs) return { skipped: true } satisfies RecountAnswer;
      const kept = rows.sum();
      const r = one(sql, "SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM file_object");
      const real = { files: Number(r?.n) || 0, bytes: Number(r?.b) || 0 };
      sql.exec("UPDATE file_sum SET files = ?, bytes = ?, counted_at = ? WHERE id = 1", real.files, real.bytes, op.at);
      const off = { files: kept.files - real.files, bytes: kept.bytes - real.bytes };
      return { off: off.files || off.bytes ? off : null } satisfies RecountAnswer;
    }
    default:
      return rows.run(op);
  }
}

// ---------- The admin's backfill and check of file_total (admin.ts) ----------

type Env = { DB: D1Database; COMPANY_DO: DurableObjectNamespace };
const door = (env: Env, id: string) => companyDo(env, id) as unknown as FileIndexDoor;

/** Each of these companies' objects writes its totals to file_total now.
 *  noObject: no index there (a deleted company). */
export async function fileTotalsBackfill(env: Env, ids: string[]) {
  let files = 0;
  let bytes = 0;
  const noObject: string[] = [];
  const failed: string[] = [];
  for (const id of ids) {
    try {
      const t = await door(env, id).fileTotalSync(id);
      if (!t) noObject.push(id);
      files += t?.files ?? 0;
      bytes += t?.bytes ?? 0;
    } catch (e) {
      failed.push(id);
      console.error("file total backfill failed", id, String(e).slice(0, 200));
    }
  }
  return { files, bytes, noObject, failed };
}

/** D1's file_object stopped changing with the deploy of this code: until
 *  migration 0153 drops it, each company's COUNT and SUM there is what D1's
 *  triggers had counted, the number to compare an object with. null: the
 *  table is gone. */
async function fileObjectTotals(db: D1Database, ids: string[]): Promise<Map<string, FileTotals> | null> {
  const out = new Map<string, FileTotals>();
  if (!ids.length) return out;
  try {
    const rows = await db
      .prepare(`SELECT company_id, COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM file_object WHERE company_id IN (${ids.map(() => "?").join(", ")}) GROUP BY company_id`)
      .bind(...ids)
      .all<{ company_id: string; n: number; b: number }>();
    for (const r of rows.results || []) out.set(String(r.company_id), { files: Number(r.n), bytes: Number(r.b) });
    return out;
  } catch (e) {
    if (/no such table: (main\.)?file_object\b/i.test(String(e))) return null;
    throw e;
  }
}

const sameTotals = (a: FileTotals, b: FileTotals) => a.files === b.files && a.bytes === b.bytes;

/** Each object's totals (read only: the check makes no object write
 *  file_total) against (at most 90 ids, one read each):
 *  - D1's file_object while it is there (frozen since the deploy): differs
 *    lists the companies whose object differs and didn't change since, a
 *    real difference to reconcile; changed: differs, but the object's
 *    totals changed since the deploy (file_object no longer follows);
 *    once file_object is gone, file_total takes its place for differs
 *  - D1's file_total, apart (fileTotalDiffers: 0 after the backfill)
 *  A missing row counts as 0 files. countOff: kept totals that aren't the
 *  rows'; notMoved: an object in another mode than "do"; noObject: no index
 *  there (a deleted company). */
export async function fileTotalsCheck(env: Env, ids: string[]) {
  const total = new Map<string, FileTotals>();
  if (ids.length) {
    const rows = await env.DB.prepare(`SELECT company_id, files, bytes FROM file_total WHERE company_id IN (${ids.map(() => "?").join(", ")})`)
      .bind(...ids)
      .all<{ company_id: string; files: number; bytes: number }>();
    for (const r of rows.results || []) total.set(String(r.company_id), { files: Number(r.files), bytes: Number(r.bytes) });
  }
  const frozen = await fileObjectTotals(env.DB, ids);
  const zero = { files: 0, bytes: 0 };
  let same = 0;
  const differs: { company: string; object: FileTotals; fileObject: FileTotals | null; fileTotal: FileTotals | null; mode: string | null; redo: number }[] = [];
  const changed: { company: string; object: FileTotals; fileObject: FileTotals | null; at: string }[] = [];
  const fileTotalDiffers: { company: string; object: FileTotals; fileTotal: FileTotals | null }[] = [];
  const countOff: { company: string; kept: FileTotals; real: FileTotals }[] = [];
  const notMoved: { company: string; mode: string; redo: number }[] = [];
  const noObject: string[] = [];
  const failed: string[] = [];
  for (const id of ids) {
    try {
      const c = await door(env, id).fileIndexCheck(id);
      if (!c) {
        noObject.push(id);
        continue;
      }
      const object = { files: c.files, bytes: c.bytes };
      const fileTotal = total.get(id) ?? null;
      const fileObject = frozen ? (frozen.get(id) ?? null) : null;
      const against = frozen ? (fileObject ?? zero) : (fileTotal ?? zero);
      if (sameTotals(object, against)) same++;
      else if (frozen && c.changedAt) changed.push({ company: id, object, fileObject, at: c.changedAt });
      else differs.push({ company: id, object, fileObject, fileTotal, mode: c.mode, redo: c.redo });
      if (!sameTotals(object, fileTotal ?? zero)) fileTotalDiffers.push({ company: id, object, fileTotal });
      if (!sameTotals(c.real, object)) countOff.push({ company: id, kept: object, real: c.real });
      if (c.mode !== null && c.mode !== "do") notMoved.push({ company: id, mode: c.mode, redo: c.redo });
    } catch (e) {
      failed.push(id);
      console.error("file total check failed", id, String(e).slice(0, 200));
    }
  }
  return { against: frozen ? "file_object" : "file_total", same, differs, changed, fileTotalDiffers, countOff, notMoved, noObject, failed };
}
