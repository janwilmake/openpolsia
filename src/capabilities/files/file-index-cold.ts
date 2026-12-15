// The file index's ops that only the crons, cleanups and tools ask for
// (range, rangeTotal, forgetPrefix, fix, recount; file-index.ts), and the
// admin's backfill and check of file_total: they come with the Worker's
// second part (late-part.ts); serving an app needs none.

import { one, prefixEnd, type FileIndexDoor, type FileIndexOp, type FileTotals, type LocalFileRows, type RecountAnswer } from "./file-index";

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
const door = (env: Env, id: string) => env.COMPANY_DO.get(env.COMPANY_DO.idFromName(id)) as unknown as FileIndexDoor;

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

/** Each object's totals against its row in file_total (at most 90 ids: one
 *  read), nothing written. mismatches: a missing row counts as 0 files;
 *  countOff: kept totals that aren't the rows'; notMoved: an object the
 *  move left in another mode than "do"; noObject: no index there. */
export async function fileTotalsCheck(env: Env, ids: string[]) {
  const d1 = new Map<string, FileTotals>();
  if (ids.length) {
    const rows = await env.DB.prepare(`SELECT company_id, files, bytes FROM file_total WHERE company_id IN (${ids.map(() => "?").join(", ")})`)
      .bind(...ids)
      .all<{ company_id: string; files: number; bytes: number }>();
    for (const r of rows.results || []) d1.set(String(r.company_id), { files: Number(r.files), bytes: Number(r.bytes) });
  }
  let same = 0;
  const mismatches: { company: string; object: FileTotals; d1: FileTotals | null; mode: string | null }[] = [];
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
      const row = d1.get(id) ?? null;
      const there = row ?? { files: 0, bytes: 0 };
      if (there.files === c.files && there.bytes === c.bytes) same++;
      else mismatches.push({ company: id, object: { files: c.files, bytes: c.bytes }, d1: row, mode: c.mode });
      if (c.real.files !== c.files || c.real.bytes !== c.bytes) countOff.push({ company: id, kept: { files: c.files, bytes: c.bytes }, real: c.real });
      if (c.mode !== null && c.mode !== "do") notMoved.push({ company: id, mode: c.mode, redo: c.redo });
    } catch (e) {
      failed.push(id);
      console.error("file total check failed", id, String(e).slice(0, 200));
    }
  }
  return { same, mismatches, countOff, notMoved, noObject, failed };
}
