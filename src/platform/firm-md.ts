// The company's own description is the document FIRM.md (a top-level
// markdown file, like README.md; Jan, 15 Dec 2026). It was titled
// "Business Profile" before. Each company object retitles that document
// once (firmMdRename: on its first ensureInit after this release, or the
// admin backfill, POST /admin/api/firm-md/backfill; and again after a
// restore from the trash, or a writeFile to the old title, finds one): same
// id, content, revision and source mark, no copy; when a FIRM.md already
// exists both stay as they are. Content is never deleted. In the second part
// (late-part.ts): the first part only asks for it once per company.

/** The document's title */
export const FIRM_MD = "FIRM.md";
/** Its old title */
export const OLD_PROFILE_TITLE = "Business Profile";

type Sql = { exec: (q: string, ...a: unknown[]) => Iterable<Record<string, unknown>> };
const first = (sql: Sql, q: string, ...a: unknown[]) => ([...sql.exec(q, ...a)][0] as Record<string, unknown> | undefined) ?? null;

/** What the rename found: renamed (the old document is FIRM.md now), both
 *  (a FIRM.md already existed: nothing changed), none (no old document),
 *  empty (the object has no documents table: nothing made) */
export type FirmMdRename = "renamed" | "both" | "none" | "empty";

/** Retitle the newest "Business Profile" to FIRM.md when there is no
 *  FIRM.md. Idempotent; one synchronous step (no await: nothing else
 *  writes in between). The update triggers (doc-store.ts DOC_REV_SQL)
 *  would count a revision and drop the document's source mark (written by
 *  an outside agent: readFile keeps showing it as untrusted): both are put
 *  back as they were. */
export function firmMdRename(sql: Sql): FirmMdRename {
  if (!first(sql, "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'document'")) return "empty";
  const old = first(sql, "SELECT id FROM document WHERE title = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", OLD_PROFILE_TITLE);
  if (!old) return "none";
  if (first(sql, "SELECT 1 AS ok FROM document WHERE title = ? LIMIT 1", FIRM_MD)) return "both";
  const id = String(old.id);
  const has = (t: string) => !!first(sql, "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?", t);
  const rev = has("document_rev") ? first(sql, "SELECT rev FROM document_rev WHERE id = ?", id) : null;
  const source = has("document_source") ? first(sql, "SELECT host, saved_at FROM document_source WHERE id = ?", id) : null;
  sql.exec("UPDATE document SET title = ? WHERE id = ?", FIRM_MD, id);
  if (rev) sql.exec("UPDATE document_rev SET rev = ? WHERE id = ?", rev.rev, id);
  if (source) sql.exec("INSERT OR REPLACE INTO document_source (id, host, saved_at) VALUES (?, ?, ?)", id, source.host, source.saved_at);
  return "renamed";
}

/** The company object's side (company-do.ts: ensureInit while its storage
 *  has no "firmMd", and the admin backfill): the rename, then "firmMd" set
 *  (to the renamed document's id; not for an object with no tables: it
 *  makes none). olderCopies: the documents still titled "Business Profile"
 *  besides one kept next to a FIRM.md that was there before (both); next
 *  to the FIRM.md this rename made, all of them are older copies. */
export async function firmMdOnce(storage: { sql: Sql; get(key: string): Promise<unknown>; put(key: string, value: unknown): Promise<void> }): Promise<{ result: FirmMdRename; olderCopies: number }> {
  const sql = storage.sql;
  const result = firmMdRename(sql);
  if (result === "empty") return { result, olderCopies: 0 };
  const firm = first(sql, "SELECT id FROM document WHERE title = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", FIRM_MD);
  const old = Number(first(sql, "SELECT COUNT(*) AS n FROM document WHERE title = ?", OLD_PROFILE_TITLE)?.n || 0);
  const done = await storage.get("firmMd");
  if (result === "renamed") {
    await storage.put("firmMd", String(firm?.id));
    return { result, olderCopies: old };
  }
  if (!done) await storage.put("firmMd", 1);
  if (result === "both" && firm && String(firm.id) === done) return { result: "none", olderCopies: old };
  return { result, olderCopies: result === "both" ? old - 1 : 0 };
}

/** A trash handler (trash.ts) whose restore may bring back a document
 *  titled "Business Profile" (one deleted before the rename): the rename
 *  runs after it, so it doesn't stay beside a missing FIRM.md. */
export function firmMdAfterRestore<H extends { restore(row: any): unknown; purge(row: any): unknown }>(h: H, sql: Sql): H {
  return {
    ...h,
    restore: async (row: any) => {
      const out = (await h.restore(row)) as Record<string, unknown>;
      if (out && !("error" in out) && firmMdRename(sql) === "renamed") return { ...out, renamed: `The document "Business Profile" it brought back is ${FIRM_MD} now.` };
      return out;
    },
    purge: (row: any) => h.purge(row)
  } as H;
}

/** A founder's AI with an older skill or tool list still names the
 *  document "Business Profile": readFile, editFile and writeFile read and
 *  write FIRM.md for it. Remove after 15 Feb 2027. */
export const firmMdAlias = (path: string): string => (path.trim().toLowerCase() === OLD_PROFILE_TITLE.toLowerCase() ? FIRM_MD : path);
