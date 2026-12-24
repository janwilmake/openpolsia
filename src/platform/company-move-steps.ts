// A whole company's move (mcp/mcp-move-company.ts, moveToCompany kind
// "company"): each company DO's half, called as move steps (move-steps.ts).
// What is left in the old company (companyLeft); its documents a page at a
// time, out of the old one and into the new one (docsOut, docsIn), with each
// one's id, revision and source mark; its company secrets, sealed for the new
// company in the old one and checked there (companySecretsOut, companySecretsIn:
// a value is never in the clear outside the two DOs); and how far a move into
// this company got (company_move_in), so the same call again goes on.
//
// Never overwritten in the new company: a document there with the same id,
// title and text was copied before (skipped); the same id and title with
// other text (changed in one of the two since an earlier call) or the same
// title with other text (the new company's own) is kept and said as a
// conflict; a secret there of the same name is kept (said, without its value).
import { open, seal } from "./secrets";
import type { MoveSecret } from "../capabilities/hosting/app-move";

type Sql = { exec: (q: string, ...a: unknown[]) => Iterable<Record<string, unknown>> };
const rows = (sql: Sql, q: string, ...a: unknown[]) => [...sql.exec(q, ...a)] as Record<string, any>[];

/** What one page of documents carries at most (an RPC's copy, and one
 *  write here); tests set them small */
export const DOCS_PAGE = { bytes: 4_000_000, rows: 200 };

/** A document on its way: as it is in the old company */
export interface MovedDoc {
  id: string;
  title: string;
  content: string;
  created_at: string;
  rev: number;
  /** Its source mark (doc-store.ts document_source): untrusted stays untrusted */
  source: { host: string; saved_at: string } | null;
}

const hasTable = (sql: Sql, name: string) => rows(sql, "SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", name).length > 0;

/** What the old company still has: its apps (an app's folder: apps/<name>),
 *  its documents (all of them, and those outside its apps' folders, with
 *  their bytes), the names of its company secrets. */
export function companyLeft(sql: Sql): { apps: { name: string; folder: string }[]; documents: number; documentBytes: number; outsideApps: number; outsideBytes: number; secrets: string[] } {
  const apps = hasTable(sql, "app")
    ? rows(sql, "SELECT name, folder FROM app WHERE disabled_by IS NOT 'move' ORDER BY name").map((r) => ({ name: String(r.name), folder: String(r.folder || `apps/${r.name}`) }))
    : [];
  const docs = rows(sql, "SELECT title, length(CAST(content AS BLOB)) AS bytes FROM document");
  const inApp = (title: string) => apps.some((a) => title.startsWith(a.folder.replace(/\/+$/, "") + "/"));
  let documentBytes = 0;
  let outsideApps = 0;
  let outsideBytes = 0;
  for (const d of docs) {
    const b = Number(d.bytes) || 0;
    documentBytes += b;
    if (!inApp(String(d.title))) {
      outsideApps++;
      outsideBytes += b;
    }
  }
  const secrets = hasTable(sql, "company_secret") ? rows(sql, "SELECT name FROM company_secret ORDER BY name").map((r) => String(r.name)) : [];
  return { apps, documents: docs.length, documentBytes, outsideApps, outsideBytes, secrets };
}

/** One page of the documents, by id after cursor, up to DOCS_PAGE.bytes
 *  (a document alone may be larger: it goes on its own page). */
export function docsOut(sql: Sql, cursor: string | null): { docs: MovedDoc[]; cursor: string | null } {
  const rev = hasTable(sql, "document_rev");
  const src = hasTable(sql, "document_source");
  const list = rows(
    sql,
    `SELECT d.id, d.title, d.content, d.created_at, ${rev ? "COALESCE(r.rev, 0)" : "0"} AS rev, ${src ? "s.host, s.saved_at" : "NULL AS host, NULL AS saved_at"}
     FROM document d ${rev ? "LEFT JOIN document_rev r ON r.id = d.id" : ""} ${src ? "LEFT JOIN document_source s ON s.id = d.id" : ""}
     WHERE d.id > ? ORDER BY d.id LIMIT ?`,
    cursor ?? "",
    DOCS_PAGE.rows + 1
  );
  const docs: MovedDoc[] = [];
  let bytes = 0;
  for (const r of list.slice(0, DOCS_PAGE.rows)) {
    const size = String(r.content).length;
    if (docs.length && bytes + size > DOCS_PAGE.bytes) break;
    bytes += size;
    docs.push({ id: String(r.id), title: String(r.title), content: String(r.content), created_at: String(r.created_at), rev: Number(r.rev) || 0, source: r.host ? { host: String(r.host), saved_at: String(r.saved_at) } : null });
  }
  const more = docs.length < list.length;
  return { docs, cursor: more ? docs[docs.length - 1].id : null };
}

/** One page saved here: new ones with their id, creation time, revision and
 *  source mark; one here already with the same text skipped; a title here
 *  with other text (copied before and changed since, or this company's
 *  own): kept (conflicts). */
export function docsIn(sql: Sql, docs: MovedDoc[]): { copied: number; already: number; conflicts: string[]; bytes: number } {
  let copied = 0;
  let already = 0;
  let bytes = 0;
  const conflicts: string[] = [];
  const rev = hasTable(sql, "document_rev");
  const src = hasTable(sql, "document_source");
  for (const d of docs) {
    if (!d || typeof d.id !== "string" || typeof d.title !== "string" || typeof d.content !== "string") continue;
    const byId = rows(sql, "SELECT title, content FROM document WHERE id = ?", d.id)[0];
    if (byId && String(byId.title) === d.title) {
      // Copied by an earlier call; changed since in one of them: said, never overwritten
      // (the old one's change would go with its delete otherwise)
      if (String(byId.content) === d.content) already++;
      else conflicts.push(d.title);
      continue;
    }
    const same = rows(sql, "SELECT content FROM document WHERE title = ?", d.title);
    if (same.length) {
      if (same.some((r) => String(r.content) === d.content)) already++;
      else conflicts.push(d.title);
      continue;
    }
    // Its id, unless one of this company's own has it (then a new one: its title says it is there next time)
    const id = byId ? crypto.randomUUID() : d.id;
    sql.exec("INSERT INTO document (id, title, content, created_at) VALUES (?, ?, ?, ?)", id, d.title, d.content, String(d.created_at || new Date().toISOString()));
    // Its revision as it was (the insert trigger counted 1), and its source mark
    if (rev && d.rev > 1) sql.exec("UPDATE document_rev SET rev = ? WHERE id = ?", Math.floor(d.rev), id);
    if (src && d.source?.host) sql.exec("INSERT OR REPLACE INTO document_source (id, host, saved_at) VALUES (?, ?, ?)", id, String(d.source.host), String(d.source.saved_at || new Date().toISOString()));
    copied++;
    bytes += d.content.length;
  }
  return { copied, already, conflicts, bytes };
}

/** The company secrets, each sealed for the new company (never in the
 *  clear outside this DO); one that can't be read here is named. */
export async function companySecretsOut(sql: Sql, authSecret: string, fromId: string, toId: string): Promise<{ sealed: MoveSecret[]; unreadable: string[] }> {
  const sealed: MoveSecret[] = [];
  const unreadable: string[] = [];
  if (!hasTable(sql, "company_secret")) return { sealed, unreadable };
  for (const r of rows(sql, "SELECT name, value_enc FROM company_secret ORDER BY name")) {
    const name = String(r.name);
    const value = await open(authSecret, fromId, name, String(r.value_enc));
    if (value === null) unreadable.push(name);
    else sealed.push({ name, sealed: await seal(authSecret, toId, name, value) });
  }
  return { sealed, unreadable };
}

/** The secrets sealed for this company, saved where the name is free; a
 *  name here already: the same value (already) or another (kept: this
 *  company's own). Only names in the answer. */
export async function companySecretsIn(sql: Sql, authSecret: string, companyId: string, sealed: MoveSecret[]): Promise<{ added: string[]; already: string[]; kept: string[] } | { error: string }> {
  const added: string[] = [];
  const already: string[] = [];
  const kept: string[] = [];
  const now = new Date().toISOString();
  for (const s of sealed) {
    if (!s || typeof s.name !== "string" || typeof s.sealed !== "string" || s.app) continue;
    const value = await open(authSecret, companyId, s.name, s.sealed);
    if (value === null) return { error: `The secret ${s.name} couldn't be read here.` };
    const here = rows(sql, "SELECT value_enc FROM company_secret WHERE name = ?", s.name)[0];
    if (here) {
      ((await open(authSecret, companyId, s.name, String(here.value_enc))) === value ? already : kept).push(s.name);
      continue;
    }
    sql.exec("INSERT INTO company_secret (name, value_enc, created_at, updated_at) VALUES (?, ?, ?, ?)", s.name, s.sealed, now, now);
    added.push(s.name);
  }
  return { added, already, kept };
}

// ---------- How far a move into this company got ----------

const MOVE_IN_SQL = `CREATE TABLE IF NOT EXISTS company_move_in (
  from_company TEXT PRIMARY KEY,
  docs_cursor TEXT,
  docs_done INTEGER NOT NULL DEFAULT 0,
  files_cursor TEXT,
  files_done INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
)`;

export interface MoveInState {
  docsCursor: string | null;
  docsDone: boolean;
  filesCursor: string | null;
  filesDone: boolean;
}

export function moveInState(sql: Sql, from: string): MoveInState {
  sql.exec(MOVE_IN_SQL);
  const r = rows(sql, "SELECT docs_cursor, docs_done, files_cursor, files_done FROM company_move_in WHERE from_company = ?", from)[0];
  return { docsCursor: r?.docs_cursor ?? null, docsDone: !!r?.docs_done, filesCursor: r?.files_cursor ?? null, filesDone: !!r?.files_done };
}

/** Where the copy is: a part done, or its next page. restart: from the
 *  start again (a call after one that finished: what came since is copied too). */
export function saveMoveIn(sql: Sql, from: string, s: Partial<MoveInState> & { restart?: boolean }): MoveInState {
  const was = s.restart ? { docsCursor: null, docsDone: false, filesCursor: null, filesDone: false } : moveInState(sql, from);
  const next: MoveInState = {
    docsCursor: s.docsCursor !== undefined ? s.docsCursor : was.docsCursor,
    docsDone: s.docsDone ?? was.docsDone,
    filesCursor: s.filesCursor !== undefined ? s.filesCursor : was.filesCursor,
    filesDone: s.filesDone ?? was.filesDone
  };
  sql.exec(MOVE_IN_SQL);
  sql.exec(
    "INSERT OR REPLACE INTO company_move_in (from_company, docs_cursor, docs_done, files_cursor, files_done, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    from,
    next.docsCursor,
    next.docsDone ? 1 : 0,
    next.filesCursor,
    next.filesDone ? 1 : 0,
    new Date().toISOString()
  );
  return next;
}
