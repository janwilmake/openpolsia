// The file index's ops that only the crons, cleanups and tools ask for
// (range, rangeTotal, forgetPrefix, fix, recount; file-index.ts): they come
// with the Worker's second part (late-part.ts); serving an app needs none.

import { one, prefixEnd, type FileIndexOp, type LocalFileRows, type RecountAnswer } from "./file-index";

/** The ops on the DO's rows that LocalFileRows.run leaves to this part. */
export function coldLocal(rows: LocalFileRows, op: FileIndexOp): unknown {
  const sql = rows.sql;
  switch (op.op) {
    case "range":
      return rows.range(op.from, op.to, op.limit, op.after, op.since, op.until);
    case "rangeTotal": {
      const r = op.before
        ? one(sql, "SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM file_object WHERE key >= ? AND key < ? AND updated_at < ?", op.from, op.to, op.before)
        : one(sql, "SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM file_object WHERE key >= ? AND key < ?", op.from, op.to);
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
