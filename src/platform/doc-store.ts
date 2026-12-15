// The company documents in the Durable Object's SQL, as uploads
// (mcp-upload.ts) and the document tools (src/tools/documents.ts) store
// them: limits, image checks, titles that are paths, the revision and
// source of each document (an outside agent's writes are marked), and the
// request log table the company AI's bash kept (admins still read it).
import { IMAGE_EXT_RE, kindFitsPath, kindLabel, sniffImage } from "../capabilities/files/image-types";
import { bytesToLatin1 } from "./net-guard";

const DOCS_ROOT = "/docs";
/** Stored size of one document (the Durable Object's SQLite holds at most
 *  2 MB per value); an image counts as its base64 text. */
export const MAX_SAVED_DOC_BYTES = 1_900_000;
/** The largest image a document holds: base64 is 4/3 of the bytes */
export const MAX_IMAGE_BYTES = Math.floor((MAX_SAVED_DOC_BYTES * 3) / 4);

const MAX_TITLE = 300;
const OTHER = "_other";

export { isImagePath } from "../capabilities/files/image-types";

export interface DocMeta {
  id: string;
  title: string;
  /** Counted up on every write of the document (0 when never counted) */
  rev: number;
}
export interface DocStore {
  /** All documents, newest first (the newest per title wins, as in deployApp). */
  list(): DocMeta[];
  /** The current revision of one document, or null when it is gone. */
  rev(id: string): number | null;
  content(id: string): string | null;
  /** Stored bytes per title (newest per title) in a folder, for its limits. */
  folderSizes(folder: string): Map<string, number>;
  /** Where a document was downloaded from (untrusted), or null. */
  source?(id: string): string | null;
  create(title: string, content: string): string;
  update(id: string, content: string): void;
}

export interface NotSaved {
  path: string;
  reason: string;
}

/** The limits of the app folder a title is in, or null. */
export type FolderLimit = (title: string) => { folder: string; maxFiles: number; maxBytes: number } | null;

// ---------- Bytes ----------

export function toBase64(b: Uint8Array): string {
  return btoa(bytesToLatin1(b));
}
export function strictUtf8(b: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(b);
  } catch {
    return null;
  }
}

/** Does the file start like the image its name says? (No server text in
 *  the reason: what a server answered is untrusted.) */
export function imageKindError(path: string, b: Uint8Array): string | null {
  const ext = (path.match(IMAGE_EXT_RE)?.[1] || "").toLowerCase();
  const kind = sniffImage(b);
  if (kindFitsPath(path, kind)) return null;
  if (kind) return `this is ${kindLabel(kind)} image, not .${ext}: give the file the right extension`;
  const text = strictUtf8(b.subarray(0, 300)) !== null;
  return `not a valid .${ext} image${text ? " (it is text, probably an error message from the server: run the curl command without -o, or cat the file, to read it)" : ""}`;
}

// ---------- Titles and paths ----------

/** A document title as a path under /docs, or null when it can't be one. */
function titlePath(title: string): string | null {
  if (!title || title.length > MAX_TITLE || title.startsWith("/") || title.endsWith("/")) return null;
  if (/[\u0000-\u001f\u007f\\]/.test(title)) return null;
  const segs = title.split("/");
  if (segs.some((s) => !s || s === "." || s === ".." || s.trim() !== s)) return null;
  if (segs[0] === OTHER) return null;
  return `${DOCS_ROOT}/${title}`;
}

/** Why a file at this path can't become a document title, or null. */
export function newTitleError(title: string): string | null {
  if (title.length > MAX_TITLE) return `the path is longer than ${MAX_TITLE} characters`;
  if (title.startsWith(OTHER + "/")) return `${OTHER}/ holds documents whose titles aren't paths; put new files elsewhere`;
  if (/[\u0000-\u001f\u007f]/.test(title)) return "the file name has control characters";
  if (title.split("/").some((s) => s.trim() !== s)) return "a file or folder name starts or ends with a space";
  // The title must be the path again when the documents are mounted
  if (titlePath(title) !== `${DOCS_ROOT}/${title}`) return "this file name can't be a document title (no backslashes, empty, . or .. parts)";
  return null;
}

// ---------- In SQL ----------

/** The company AI's bash request log (no longer written; admins read the
 *  last entries in /admin/api/company/:id as netLog). */
export const NET_LOG_TABLE_SQL = `CREATE TABLE IF NOT EXISTS bash_net_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  method TEXT NOT NULL,
  host TEXT NOT NULL,
  path TEXT NOT NULL,
  status TEXT NOT NULL,
  bytes_out INTEGER NOT NULL DEFAULT 0,
  bytes_in INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL
)`;

export function recentNetLog(sql: any, limit = 100): Record<string, unknown>[] {
  try {
    return [...sql.exec("SELECT at, method, host, path, status, bytes_out, bytes_in, kind FROM bash_net_log ORDER BY id DESC LIMIT ?", limit)];
  } catch {
    return [];
  }
}

/** A revision per document, counted up by SQLite on every insert and
 *  update (whoever writes), where a document came from (document_source;
 *  any other write clears it), and how many there are (document_count:
 *  counted once, then kept by the triggers; repo-index.ts copies it to D1
 *  for /dashboard). Created in ensureInit. */
export const DOC_REV_SQL = `
  CREATE TABLE IF NOT EXISTS document_rev (id TEXT PRIMARY KEY, rev INTEGER NOT NULL DEFAULT 0);
  CREATE TRIGGER IF NOT EXISTS document_rev_insert AFTER INSERT ON document BEGIN
    INSERT OR REPLACE INTO document_rev (id, rev) VALUES (NEW.id, COALESCE((SELECT rev FROM document_rev WHERE id = NEW.id), 0) + 1);
  END;
  CREATE TRIGGER IF NOT EXISTS document_rev_update AFTER UPDATE ON document BEGIN
    INSERT OR REPLACE INTO document_rev (id, rev) VALUES (NEW.id, COALESCE((SELECT rev FROM document_rev WHERE id = NEW.id), 0) + 1);
  END;
  CREATE TRIGGER IF NOT EXISTS document_rev_delete AFTER DELETE ON document BEGIN
    DELETE FROM document_rev WHERE id = OLD.id;
  END;
  CREATE TABLE IF NOT EXISTS document_count (id INTEGER PRIMARY KEY CHECK (id = 1), n INTEGER NOT NULL);
  INSERT OR IGNORE INTO document_count (id, n) SELECT 1, COUNT(*) FROM document WHERE NOT EXISTS (SELECT 1 FROM document_count);
  CREATE TRIGGER IF NOT EXISTS document_count_insert AFTER INSERT ON document BEGIN UPDATE document_count SET n = n + 1 WHERE id = 1; END;
  CREATE TRIGGER IF NOT EXISTS document_count_delete AFTER DELETE ON document BEGIN UPDATE document_count SET n = n - 1 WHERE id = 1; END;
  CREATE TABLE IF NOT EXISTS document_source (id TEXT PRIMARY KEY, host TEXT NOT NULL, saved_at TEXT NOT NULL);
  CREATE TRIGGER IF NOT EXISTS document_source_update AFTER UPDATE ON document BEGIN
    DELETE FROM document_source WHERE id = NEW.id;
  END;
  CREATE TRIGGER IF NOT EXISTS document_source_delete AFTER DELETE ON document BEGIN
    DELETE FROM document_source WHERE id = OLD.id;
  END;
`;

/** The source of a document an outside agent wrote or uploaded (MCP):
 *  readFile gives it between untrusted markers, like a download. */
export const MCP_DOC_SOURCE = "mcp";
/** The source of a call's notes (meet-notes.ts): the guests' words, untrusted. */
export const MEET_DOC_SOURCE = "meeting";

/** Mark documents as written by an outside agent (after the write: any
 *  other write clears the mark, see the trigger). */
export function markMcpDocuments(sql: any, ids: string[]) {
  for (const id of ids) {
    try {
      sql.exec("INSERT OR REPLACE INTO document_source (id, host, saved_at) VALUES (?, ?, ?)", id, MCP_DOC_SOURCE, new Date().toISOString());
    } catch (e) {
      console.error("document source failed", String(e).slice(0, 200));
    }
  }
}

/** Where a document came from: an outside agent (MCP_DOC_SOURCE), or the
 *  host the company AI's bash downloaded it from. Untrusted content,
 *  wrapped in UNTRUSTED markers when readFile gives it. Any later write by
 *  anything else clears it (trigger). */
export function documentSource(sql: any, id: string): string | null {
  try {
    const r = [...sql.exec("SELECT host FROM document_source WHERE id = ?", id)][0] as any;
    return r ? String(r.host) : null;
  } catch {
    return null;
  }
}

/** The company documents, for uploads (mcp-upload.ts). */
export function sqlDocStore(sql: any): DocStore {
  return {
    list: () =>
      ([...sql.exec(
        "SELECT d.id, d.title, COALESCE(r.rev, 0) AS rev FROM document d LEFT JOIN document_rev r ON r.id = d.id ORDER BY d.created_at DESC, d.rowid DESC"
      )] as any[]).map((r) => ({ id: String(r.id), title: String(r.title), rev: Number(r.rev) || 0 })),
    rev: (id) => {
      const r = [...sql.exec("SELECT COALESCE(r.rev, 0) AS rev FROM document d LEFT JOIN document_rev r ON r.id = d.id WHERE d.id = ?", id)][0] as any;
      return r ? Number(r.rev) || 0 : null;
    },
    content: (id) => {
      const r = [...sql.exec("SELECT content FROM document WHERE id = ?", id)][0] as any;
      return r ? String(r.content) : null;
    },
    source: (id) => documentSource(sql, id),
    // Only when saving into an app folder: its documents' stored sizes
    folderSizes: (folder) => {
      const prefix = folder + "/";
      const out = new Map<string, number>();
      for (const r of [...sql.exec(
        "SELECT title, length(CAST(content AS BLOB)) AS bytes FROM document WHERE substr(title, 1, ?) = ? ORDER BY created_at DESC, rowid DESC",
        prefix.length,
        prefix
      )] as any[]) {
        if (!out.has(String(r.title))) out.set(String(r.title), Number(r.bytes) || 0);
      }
      return out;
    },
    create: (title, content) => {
      const id = crypto.randomUUID();
      sql.exec("INSERT INTO document (id, title, content, created_at) VALUES (?, ?, ?, ?)", id, title, content, new Date().toISOString());
      return id;
    },
    update: (id, content) => {
      sql.exec("UPDATE document SET content = ? WHERE id = ?", content, id);
    }
  };
}
