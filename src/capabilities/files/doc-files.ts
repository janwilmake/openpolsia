// The binary files of the documents: images, fonts, PDFs and audio
// (image-types.ts isBase64Path) are company files in R2 at the document's
// own path (<companyId>/files/<path>, also apps/<app>/<path>: files.ts),
// never base64 in the company DO. One rule: text is a document, binary is
// a file.
//
// Before this (until Dec 2026) such a file of up to MAX_IMAGE_BYTES was a
// document whose content is its base64. Those are read as before until the
// move below has taken them (an R2 file at the path wins over a document
// there), and nothing writes new ones:
//   uploads, the drop zone (mcp-upload.ts planEntry), bash
//   (shell/plan.ts), copyFile (mcp-files.ts), a repo's restore and merge
//   (repos.ts) write the file here; a restore from the trash of such a
//   document moves it here (withDocFiles)
//   deployApp reads the folder's files (folderDocFilesBase64): a version
//   keeps them as before (app_file, base64), so serving is unchanged
//
// Trash: a document trash entry can hold such files too (a folder's
// documents and its images, deleted or replaced together): they move under
// <companyId>/trash/<entry id>/<path> (still counted, and billed, until the
// entry is purged) and come back with it (withDocFiles).
//
// The move of the documents from before (moveDocFilesHere, per company, a
// few at a time; the cron: moveDocFilesCron) copies each one, reads the
// copy back, and only when its bytes are the document's and the document
// didn't change meanwhile deletes the document. Safe to run again at any
// time. Off until the row "*" of doc_file_move (migration 0152) says "run".
// Only the cron, the tools and a move use this file: it loads behind
// late(), never with what serves apps.

import { FilesError, filePathError, forgetObjects, newVer, storageBlocked, type FilesBindings, type FilesTier } from "./files";
import { MovableFiles, copyForMove, isCopyOf, moveObject, thereForMove } from "./copy-object";
import { fileIndex } from "./file-index";
import { BINARY_TYPES, IMAGE_EXTS, base64TypeOf, isBase64Path } from "./image-types";
import { imageBytes } from "./images";
import { MAX_IMAGE_BYTES, toBase64 } from "../../platform/doc-store";
import { MAX_APP_BYTES_PAID, MAX_APP_FILES } from "../hosting/apps";
import { MAX_TRASH_DOCUMENTS, TRASH_DAYS, addTrash, trashDocuments, trashData, whileFilling, type TrashHandler, type TrashRow } from "../../platform/trash";
import { companyDo } from "../../platform/company-region";

/** A path whose file is binary: kept in R2, not as a document */
export const isDocFilePath = (title: string) => isBase64Path(title);

/** SQL: the documents whose titles are binary files' (isDocFilePath) */
export const DOC_FILE_TITLE_SQL = "(" + [...IMAGE_EXTS, ...Object.keys(BINARY_TYPES)].map((e) => `lower(title) LIKE '%.${e}'`).join(" OR ") + ")";

/** Why a binary file can't be at this document path in company files, or
 *  null (a document title allows more than a file name: such a title
 *  stays a document from before) */
export function docFilePathError(title: string): string | null {
  const bad = filePathError(title);
  if (bad) return bad;
  const s = title.split("/");
  if (s[0] === "apps" && (s.length < 3 || s[2] === "preview" || s[2] === "production")) {
    return s.length < 3 ? "a file can't be directly in apps/: put it in an app's folder" : `apps/${s[1]}/${s[2]}/ is the app's own files (env.FILES): put the app's images elsewhere in its folder, e.g. apps/${s[1]}/images/`;
  }
  return null;
}

export const filesPrefix = (companyId: string) => `${companyId}/files/`;
const bundlePrefix = (companyId: string, entryId: string) => `${companyId}/trash/${entryId}/`;
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.byteLength === b.byteLength && a.every((x, i) => x === b[i]);
/** An R2 object's bytes */
const bytesOf = async (o: { body: ReadableStream }) => new Uint8Array(await new Response(o.body).arrayBuffer());

export interface DocFilesEnv extends FilesBindings {}

/** The company files that hold the documents' binary files: no daily
 *  operations counted (uploads have their own daily bytes); tier "paid"
 *  has no fixed limit (the move of what was there already) */
export function docFiles(env: DocFilesEnv, companyId: string, o: { tier?: FilesTier; onSize?: (delta: number) => void } = {}): MovableFiles {
  if (!env.FILES) throw new FilesError(503, "Files aren't available right now.");
  return new MovableFiles({ bucket: env.FILES, db: env.DB, companies: env.COMPANY_DO, companyId, tier: o.tier ?? "paid", scope: { kind: "company" }, onSize: o.onSize, docs: true });
}

export interface DocFile {
  /** The document path (its title) */
  path: string;
  size: number;
  uploaded: Date;
  etag: string;
}

/** The binary files in a folder ("apps/site"; "" for all) and below, from
 *  R2 itself, at most `max`. */
export async function listDocFiles(bucket: R2Bucket | undefined, companyId: string, folder: string, max = 5000): Promise<{ files: DocFile[]; truncated: boolean }> {
  return listCompanyFiles(bucket, companyId, folder, max, isDocFilePath);
}

/** Every company file in a folder ("apps/site"; "" for all) and below,
 *  from R2 itself, at most `max`: the documents' binary files and any
 *  other company file (a zip, a .bin, a file too large for a document:
 *  files.ts). `only`: just the paths it says yes to. */
export async function listCompanyFiles(bucket: R2Bucket | undefined, companyId: string, folder: string, max = 5000, only?: (path: string) => boolean): Promise<{ files: DocFile[]; truncated: boolean }> {
  if (!bucket) return { files: [], truncated: false };
  const base = filesPrefix(companyId);
  const prefix = base + (folder ? folder.replace(/\/+$/, "") + "/" : "");
  const files: DocFile[] = [];
  let cursor: string | undefined;
  for (;;) {
    const r = await bucket.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
    for (const o of r.objects) {
      const path = o.key.slice(base.length);
      if (only && !only(path)) continue;
      if (files.length >= max) return { files, truncated: true };
      files.push({ path, size: o.size, uploaded: o.uploaded, etag: o.httpEtag || o.etag });
    }
    if (!r.truncated) return { files, truncated: false };
    cursor = (r as { cursor?: string }).cursor;
    if (!cursor) return { files, truncated: false };
  }
}

/** The bytes at a binary document path: the company file, else the newest
 *  base64 document there from before; null: neither. */
export async function docFileBytes(env: { FILES?: R2Bucket }, sql: any, companyId: string, title: string): Promise<Uint8Array | null> {
  if (env.FILES && !docFilePathError(title)) {
    const o = await env.FILES.get(filesPrefix(companyId) + title);
    if (o) return await bytesOf(o);
  }
  const row = [...sql.exec("SELECT content FROM document WHERE title = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", title)][0] as { content?: string } | undefined;
  return row ? imageBytes(String(row.content ?? "")) : null;
}

/** deployApp (apps.ts): each binary file of the folder as the version
 *  keeps it (base64, as a document held it), by its path in the folder.
 *  error: one is over what a version's file holds (MAX_SAVED_DOC_BYTES as
 *  base64), or they are more or larger than any app may be: decided from
 *  the listing, before a body is read (the company DO's memory). R2 is
 *  read directly: a deploy is no file operation of the day's limit. */
export async function folderDocFilesBase64(env: { FILES?: R2Bucket }, companyId: string, folder: string): Promise<{ files: Map<string, string>; error?: string }> {
  const out = new Map<string, string>();
  if (!env.FILES) return { files: out };
  const dir = folder.replace(/\/+$/, "") + "/";
  const { files, truncated } = await listDocFiles(env.FILES, companyId, folder, MAX_APP_FILES + 1);
  const tooLarge = files.filter((f) => f.size > MAX_IMAGE_BYTES);
  if (tooLarge.length) {
    const list = tooLarge.slice(0, 5).map((f) => `${f.path} (${Math.round(f.size / 1024)} KB)`).join(", ");
    return { files: out, error: `Too large for an app's folder (at most ${Math.floor(MAX_IMAGE_BYTES / 1024)} KB each): ${list}. Make them smaller, or move them out of ${dir}.` };
  }
  const bytes = files.reduce((n, f) => n + Math.ceil(f.size / 3) * 4, 0);
  if (truncated || files.length > MAX_APP_FILES || bytes > MAX_APP_BYTES_PAID) {
    return { files: out, error: `${dir} has ${truncated ? "more than " : ""}${files.length} images, fonts, PDFs and audio files (${Math.round(bytes / 1024)} KB as an app keeps them); an app can have at most ${MAX_APP_FILES} files and ${MAX_APP_BYTES_PAID / 1024 / 1024} MB.` };
  }
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(8, files.length) }, async () => {
      while (next < files.length) {
        const f = files[next++];
        const o = await env.FILES!.get(filesPrefix(companyId) + f.path);
        if (o) out.set(f.path.slice(dir.length), toBase64(await bytesOf(o)));
      }
    })
  );
  return { files: out };
}

/** Stored bytes per path of a folder's binary files as a deploy counts
 *  them (base64), for an upload's app folder limits */
export async function folderDocFileSizes(env: { FILES?: R2Bucket }, companyId: string, folder: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const f of (await listDocFiles(env.FILES, companyId, folder)).files) out.set(f.path, Math.ceil(f.size / 3) * 4);
  return out;
}


// ---------- One document from before ----------

export interface DocToFileDeps {
  sql: any;
  env: DocFilesEnv;
  companyId: string;
  /** The company's files grew or shrank (billing: apps.ts noteFilesDelta) */
  onSize?: (delta: number) => void;
}
export type DocToFile =
  | { done: "moved"; bytes: number }
  /** The file at the path is this document's bytes already */
  | { done: "same"; bytes: number }
  /** The file at the path is another (newer): the document went to the trash */
  | { done: "older"; trashId: string }
  /** Stays a document (why) */
  | { done: "skipped"; reason: string }
  /** Not now (why): the next run tries again */
  | { done: "failed"; reason: string };

const revOf = (sql: any, id: string): number | null => {
  const r = [...sql.exec("SELECT COALESCE(r.rev, 0) AS rev FROM document d LEFT JOIN document_rev r ON r.id = d.id WHERE d.id = ?", id)][0] as { rev: number } | undefined;
  return r ? Number(r.rev) || 0 : null;
};

/** Store bytes at a path only if nothing is there (a conditional put:
 *  never over a file an upload wrote meanwhile), counted in the company's
 *  index and billing as files.ts put does. Its etag, or null when the
 *  path was taken. While the budget stops the files from growing:
 *  refused (the next run tries again). */
async function putIfAbsent(d: DocToFileDeps, title: string, bytes: Uint8Array): Promise<string | null> {
  const env = d.env;
  if (await storageBlocked(env.DB, d.companyId)) throw new FilesError(507, "the company's storage can't grow now (its budget)");
  const key = filesPrefix(d.companyId) + title;
  const index = fileIndex(env, d.companyId);
  const r = await index.reserve(key, bytes.byteLength, null, newVer());
  if (!r) throw new FilesError(503, "the files couldn't be counted");
  let stored: R2Object | null;
  try {
    stored = await env.FILES!.put(key, bytes, { httpMetadata: { contentType: base64TypeOf(title) }, onlyIf: new Headers({ "If-None-Match": "*" }) });
  } catch (e) {
    await index.rollback(r).catch(() => {});
    throw e;
  }
  if (!stored) {
    await index.rollback(r).catch(() => {});
    return null;
  }
  const delta = bytes.byteLength - (r.old?.size ?? 0);
  if (delta) d.onSize?.(delta);
  return stored.httpEtag || stored.etag || "";
}

/** A base64 document from before to its company file at the same path:
 *  copied, read back, and deleted only when the copy has its bytes and
 *  the document didn't change meanwhile. */
export async function docToFile(d: DocToFileDeps, id: string): Promise<DocToFile> {
  if (!d.env.FILES) return { done: "failed", reason: "files aren't available" };
  const row = [...d.sql.exec("SELECT d.title, d.content, COALESCE(r.rev, 0) AS rev FROM document d LEFT JOIN document_rev r ON r.id = d.id WHERE d.id = ?", id)][0] as
    | { title: string; content: string; rev: number }
    | undefined;
  if (!row) return { done: "skipped", reason: "gone meanwhile" };
  const title = String(row.title);
  if (!isDocFilePath(title)) return { done: "skipped", reason: "not a binary file's path" };
  const bad = docFilePathError(title);
  if (bad) return { done: "skipped", reason: bad };
  const bytes = imageBytes(String(row.content ?? ""));
  // (an .ico or a font saved as text before they were binary: image-types.ts wasTextBefore)
  if (!bytes) return { done: "skipped", reason: "its content isn't base64 (a text from before)" };
  const rev = Number(row.rev) || 0;
  const key = filesPrefix(d.companyId) + title;
  const there = await d.env.FILES.get(key);
  const files = docFiles(d.env, d.companyId, { onSize: d.onSize });
  /** Not now: a copy this call wrote goes again (a file wins over the
   *  document, so a stale copy would hide a newer document) */
  let mine: string | undefined;
  const notNow = async (reason: string): Promise<DocToFile> => {
    // (only the copy itself: not a file another write put there meanwhile)
    if (!there && mine !== undefined && (await d.env.FILES!.head(key))?.httpEtag === mine) await files.delete(title).catch((e) => console.error("doc file copy not taken back", String(e).slice(0, 200)));
    return { done: "failed", reason };
  };
  if (there) {
    const have = await bytesOf(there);
    if (!sameBytes(have, bytes)) {
      // The file is newer (it wins everywhere already): the document is
      // an older version, kept in the trash
      if (revOf(d.sql, id) !== rev) return { done: "failed", reason: "changed meanwhile" };
      const t = trashDocuments(d.sql, { ids: [id] }, "system", { name: `${title} (an older version: the file at this path is newer)` });
      if ("error" in t) return { done: "failed", reason: t.error };
      return { done: "older", trashId: t.trashed[0].id };
    }
  } else {
    try {
      const put = await putIfAbsent(d, title, bytes);
      // A file written at the path meanwhile (an upload): it stays; the
      // next run finds it there
      if (put === null) return { done: "failed", reason: "a file was written at the path meanwhile" };
      mine = put;
    } catch (e) {
      return notNow(e instanceof FilesError ? e.message : String((e as Error)?.message || e).slice(0, 200));
    }
  }
  // Read back: only the same bytes let the document go
  try {
    const back = await d.env.FILES.get(key);
    if (!back || !sameBytes(await bytesOf(back), bytes)) return notNow("the copy didn't read back the same");
  } catch (e) {
    return notNow(`the copy couldn't be read back (${String((e as Error)?.message || e).slice(0, 120)})`);
  }
  if (revOf(d.sql, id) !== rev) return notNow("changed meanwhile");
  d.sql.exec("DELETE FROM document WHERE id = ?", id);
  return { done: there ? "same" : "moved", bytes: bytes.byteLength };
}

// ---------- The move of the documents from before ----------

export interface MoveDocFilesAnswer {
  moved: number;
  same: number;
  older: number;
  skipped: number;
  failed: number;
  /** Documents still to move after this run (not counting skipped ones) */
  left: number;
  bytes: number;
  errors?: string[];
}

/** The next `max` binary documents of this company (in its DO) to files. */
export async function moveDocFilesHere(d: DocToFileDeps, o: { max?: number } = {}): Promise<MoveDocFilesAnswer> {
  const max = Math.max(1, Math.min(o.max ?? 40, 500));
  const out: MoveDocFilesAnswer = { moved: 0, same: 0, older: 0, skipped: 0, failed: 0, left: 0, bytes: 0 };
  // Newest first per title: it becomes the file, an older copy then meets it
  const rows = [...d.sql.exec(`SELECT id, title FROM document WHERE ${DOC_FILE_TITLE_SQL} ORDER BY title, created_at DESC, rowid DESC`)] as { id: string; title: string }[];
  const errors = new Set<string>();
  let tried = 0;
  for (const r of rows) {
    const title = String(r.title);
    if (!isDocFilePath(title) || docFilePathError(title)) {
      out.skipped++;
      continue;
    }
    if (tried >= max) {
      out.left++;
      continue;
    }
    tried++;
    const x = await docToFile(d, String(r.id));
    if (x.done === "moved" || x.done === "same") {
      out[x.done]++;
      out.bytes += x.bytes;
    } else if (x.done === "older") out.older++;
    else if (x.done === "skipped") out.skipped++;
    else {
      out.failed++;
      out.left++;
      errors.add(x.reason.slice(0, 160));
    }
  }
  if (errors.size) out.errors = [...errors].slice(0, 5);
  if (out.moved || out.same || out.older) console.log(JSON.stringify({ doc_files_moved: d.companyId, ...out }));
  return out;
}

/** The DO's door for the cron (company-do.ts docFilesMove) */
export interface DocFilesDoor {
  docFilesMove(companyId: string, o?: { max?: number }): Promise<MoveDocFilesAnswer | { error: string }>;
}

/** The row of doc_file_move that turns the move on: state "run". Anything
 *  else (or no row, as shipped) and nothing moves; "held" is the stop. */
export const DOC_FILES_SWITCH = "*";
export const DOC_FILES_COMPANIES_PER_RUN = 20;
export const DOC_FILES_PER_COMPANY = 40;

const noMoveTable = (e: unknown) => /no such table: (main\.)?doc_file_move\b/i.test(String(e));

/** The cron (worker.ts, every 15 minutes): the next companies' documents
 *  from before, DOC_FILES_PER_COMPANY each. Each company's row:
 *    moving  more to do (also before its first call: a stop finds it)
 *    done    nothing left to move (skipped ones stay documents)
 *    failed  tried again next run
 *    held    set by hand: never again until set to moving
 *  Off as shipped: only with the row "*" at state "run". */
export async function moveDocFilesCron(
  env: { DB: D1Database; COMPANY_DO: DurableObjectNamespace },
  o: { companies?: number; perCompany?: number } = {}
): Promise<{ company: string; state: string; moved: number; left: number }[]> {
  let on: boolean;
  try {
    on = (await env.DB.prepare("SELECT state FROM doc_file_move WHERE company_id = ?").bind(DOC_FILES_SWITCH).first<{ state: string }>())?.state === "run";
  } catch (e) {
    if (noMoveTable(e)) return [];
    throw e;
  }
  if (!on) return [];
  const now = () => new Date().toISOString();
  const todo = (
    await env.DB.prepare(
      `SELECT c.id AS company_id FROM "company" c LEFT JOIN doc_file_move m ON m.company_id = c.id
       WHERE m.state IS NULL OR m.state IN ('moving', 'failed') ORDER BY m.updated_at IS NOT NULL, m.updated_at LIMIT ?`
    )
      .bind(o.companies ?? DOC_FILES_COMPANIES_PER_RUN)
      .all<{ company_id: string }>()
  ).results.map((r) => String(r.company_id));
  const out: { company: string; state: string; moved: number; left: number }[] = [];
  for (const companyId of todo) {
    // Its row first, and not when stopped meanwhile (the switch, or this company held)
    const go = await env.DB.prepare(
      `INSERT INTO doc_file_move (company_id, state, updated_at) VALUES (?1, 'moving', ?2)
       ON CONFLICT(company_id) DO UPDATE SET updated_at = excluded.updated_at WHERE doc_file_move.state != 'held'
       AND EXISTS (SELECT 1 FROM doc_file_move WHERE company_id = ?3 AND state = 'run') RETURNING state`
    )
      .bind(companyId, now(), DOC_FILES_SWITCH)
      .first<{ state: string }>()
      .catch((e) => (console.error("doc file move row not written", String(e).slice(0, 200)), null));
    if (!go) continue;
    let state = "failed";
    let a: MoveDocFilesAnswer | null = null;
    let error: string | null = null;
    try {
      const r = await (companyDo(env, companyId) as unknown as DocFilesDoor).docFilesMove(companyId, { max: o.perCompany ?? DOC_FILES_PER_COMPANY });
      if ("error" in r) error = r.error;
      else {
        a = r;
        state = r.left ? (r.failed && !r.moved && !r.same && !r.older ? "failed" : "moving") : "done";
        if (r.errors?.length) error = r.errors.join("; ");
      }
    } catch (e) {
      error = String((e as Error)?.message || e).slice(0, 200);
    }
    out.push({ company: companyId, state, moved: a?.moved ?? 0, left: a?.left ?? 0 });
    await env.DB.prepare(
      `UPDATE doc_file_move SET state = ?2, moved = moved + ?3, skipped = ?4, left_docs = ?5, bytes = bytes + ?6, error = ?7, updated_at = ?8 WHERE company_id = ?1 AND state != 'held'`
    )
      .bind(companyId, state, (a?.moved ?? 0) + (a?.same ?? 0), a?.skipped ?? 0, a?.left ?? null, a?.bytes ?? 0, error, now())
      .run()
      .catch((e) => console.error("doc file move row not written", String(e).slice(0, 200)));
  }
  return out;
}

// ---------- Trash: binary files with a document entry ----------

/** Move these binary files (document paths) into a document trash entry.
 *  The paths moved (a path without a file is left out). */
export async function trashDocFilesInto(env: DocFilesEnv, companyId: string, entryId: string, paths: string[]): Promise<string[]> {
  if (!env.FILES) return [];
  const moved: string[] = [];
  const index = fileIndex(env, companyId);
  return whileFilling(entryId, async () => {
    for (const path of paths) {
      if (docFilePathError(path)) continue;
      const m = await moveObject(env, filesPrefix(companyId) + path, bundlePrefix(companyId, entryId) + path, { index });
      if (m && typeof m === "object") moved.push(path);
    }
    return moved;
  });
}

/** A folder's documents and binary files to the trash as one entry
 *  (deleteDocuments, a replacing upload, a move's old copy). ids: only
 *  these documents (else the folder's); files: only these paths (else the
 *  folder's). Null: nothing there. */
export async function trashFolder(
  d: { sql: any; env?: DocFilesEnv; companyId: string },
  folder: string,
  o: { by: string; name: string; ids?: string[]; files?: string[]; replace?: boolean; added?: string[] }
): Promise<{ id: string; line: string; documents: number; files: string[]; purgeAt: string } | { error: string } | null> {
  const paths = o.files ?? (d.env?.FILES ? (await listDocFiles(d.env.FILES, d.companyId, folder)).files.map((f) => f.path) : []);
  const ids = o.ids ?? ([...d.sql.exec("SELECT id FROM document WHERE title >= ? AND title < ?", folder + "/", folder + "0")] as { id: string }[]).map((r) => String(r.id));
  if (!ids.length && !paths.length) return null;
  if (paths.length > MAX_TRASH_DOCUMENTS) return { error: `${folder}/ has ${paths.length} images, fonts, PDFs and audio files; at most ${MAX_TRASH_DOCUMENTS} go to the trash at once. Nothing was moved.` };
  let entry: { id: string; line: string; purgeAt: string };
  if (ids.length) {
    const t = trashDocuments(d.sql, { ids }, o.by, { name: o.name, all: true, ...(o.replace ? { replace: true, added: o.added } : {}) });
    if ("error" in t) return t;
    entry = { id: t.trashed[0].id, line: t.trashed[0].line, purgeAt: t.restoreUntil };
  } else {
    entry = addTrash(d.sql, { kind: "document", name: o.name, data: { count: 0, titles: [], files: paths.length, ...(o.replace ? { replace: true, added: o.added ?? [] } : {}) }, by: o.by });
  }
  const moved = d.env ? await trashDocFilesInto(d.env, d.companyId, entry.id, paths) : [];
  if (moved.length && ids.length) noteEntryFiles(d.sql, entry.id, { files: moved.length });
  return { ...entry, documents: ids.length, files: moved };
}

/** Company files one delete copies into the trash, as one bash command
 *  may (shell/plan.ts MAX_FILE_STEPS, MAX_FILE_STEP_BYTES; doc-files-test
 *  checks they are the same: plan.ts imports this file); one larger file
 *  goes on its own. More: the same call again takes the next ones. */
export const TRASH_STEP_FILES = 50;
export const TRASH_STEP_BYTES = 200 * 1024 * 1024;

/** These company files (document paths) into a trash entry, one at a
 *  time, each only if it is still the file that was read (moveObject).
 *  Stops at the first failure: what moved stays in the entry. */
async function moveFilesInto(env: DocFilesEnv, companyId: string, entryId: string, paths: string[]): Promise<{ moved: string[]; changed: string[]; left: string[]; error?: string }> {
  const out = { moved: [] as string[], changed: [] as string[], left: [] as string[] };
  const index = fileIndex(env, companyId);
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i];
    try {
      const m = await moveObject(env, filesPrefix(companyId) + path, bundlePrefix(companyId, entryId) + path, { index });
      if (m === "changed") out.changed.push(path);
      else if (m) out.moved.push(path);
    } catch (e) {
      return { ...out, left: paths.slice(i), error: String((e as Error)?.message || e).slice(0, 200) };
    }
  }
  return out;
}

const fileWord = (n: number) => `${n} file${n === 1 ? "" : "s"}`;
const mbLabel = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${Math.round((n / 1024 / 1024) * 10) / 10} MB`);

/** deleteDocuments (deleteFile with paths, ids or a folder): documents and
 *  every company file at those paths or in that folder (images, PDFs, but
 *  also a zip, a .bin or a file too large for a document), into the trash
 *  as one entry. Until 23 Dec 2026 only the binary files of documents
 *  (isDocFilePath) went: a folder's other files stayed, and their paths
 *  answered "No document". An app's own files (apps/<app>/preview|production/)
 *  are not company files: trashAppFilesFolder takes those.
 *  Files are copied (moveObject), so one call takes at most
 *  TRASH_STEP_FILES and TRASH_STEP_BYTES of them, with the documents;
 *  `more` says what is left (the same call again takes the next ones, in
 *  an entry of their own). A failure midway keeps what moved in the entry
 *  and says what stayed. */
export async function trashDocumentsAndFiles(
  d: { sql: any; env?: DocFilesEnv; companyId: string },
  input: { ids?: string[]; folder?: string; paths?: string[] },
  by: string
): Promise<
  | (Extract<ReturnType<typeof trashDocuments>, { trashed: unknown }> & { files?: string[]; fileCount?: number; filesNote?: string; more?: string; left?: string[]; filesError?: string })
  | { error: string }
> {
  const folder = String(input.folder || "").trim().replace(/^\/+|\/+$/g, "");
  const paths = (input.paths || []).map((p) => String(p || "").trim().replace(/^\/+/, "")).filter(Boolean);
  const found: { path: string; size: number }[] = [];
  let listCut = false;
  if (d.env?.FILES) {
    if (folder) {
      const l = await listCompanyFiles(d.env.FILES, d.companyId, folder, 1000);
      for (const f of l.files) if (!docFilePathError(f.path)) found.push({ path: f.path, size: f.size });
      listCut = l.truncated;
    }
    for (const p of paths) {
      if (docFilePathError(p) || found.some((f) => f.path === p)) continue;
      const h = await d.env.FILES.head(filesPrefix(d.companyId) + p);
      if (h) found.push({ path: p, size: h.size });
    }
  }
  if (!found.length) return trashDocuments(d.sql, input, by);
  // This call's files: up to the step's count and bytes (the first one always)
  let bytes = 0;
  const take: string[] = [];
  for (const f of found) {
    if (take.length >= TRASH_STEP_FILES || (take.length && bytes + f.size > TRASH_STEP_BYTES)) break;
    take.push(f.path);
    bytes += f.size;
  }
  const notNow = found.slice(take.length);
  const files = found.map((f) => f.path);
  // The paths that are files only aren't missing documents
  const docPaths = paths.filter((p) => !files.includes(p) || [...d.sql.exec("SELECT 1 FROM document WHERE title = ? LIMIT 1", p)].length);
  const hasDocs = (input.ids || []).length || docPaths.length || (folder && [...d.sql.exec("SELECT 1 FROM document WHERE title >= ? AND title < ? LIMIT 1", folder + "/", folder + "0")].length);
  let t: ReturnType<typeof trashDocuments>;
  if (hasDocs) t = trashDocuments(d.sql, { ...input, paths: docPaths }, by, take.length > 1 || folder ? { name: folder ? `${folder}/` : `${paths.length + (input.ids || []).length} documents and files` } : {});
  else {
    const e = addTrash(d.sql, { kind: "document", name: folder ? `${folder}/` : take.length === 1 ? `file ${take[0]}` : fileWord(take.length), data: { count: 0, titles: [] }, by });
    t = { trashed: [{ id: e.id, line: e.line }], count: 0, deleted: [], restoreUntil: e.purgeAt };
  }
  if ("error" in t) return t;
  const id = t.trashed[0].id;
  const m = await whileFilling(id, () => moveFilesInto(d.env!, d.companyId, id, take));
  if (m.moved.length) noteEntryFiles(d.sql, id, { files: m.moved.length });
  else if (!hasDocs) {
    // A failure may come after the copy, or even the delete: then what is in
    // the entry stays listed (its restore, or its purge)
    if (m.error) {
      const kept = await bundleFiles(d.env!, d.companyId, id).catch(() => null);
      if (!kept || kept.length) {
        if (kept) noteEntryFiles(d.sql, id, { files: kept.length });
        return { error: `Not finished: ${m.error} The trash may have a copy already: restoreFromTrash {id: "${id}"} puts it back.` };
      }
    }
    // Nothing in it after all (gone or changed meanwhile: another delete, an upload)
    d.sql.exec("DELETE FROM trash WHERE id = ?", id);
    return { error: m.error ? `Nothing was deleted: ${m.error}` : `Nothing was deleted: ${take.length === 1 ? take[0] : "those files"} changed or went meanwhile (an upload, another delete). listFiles shows what is there now.` };
  }
  const left = [...m.left, ...notNow.map((f) => f.path)];
  const leftBytes = found.filter((f) => left.includes(f.path)).reduce((n, f) => n + f.size, 0);
  const howMany = `${listCut ? "more than " : ""}${fileWord(left.length)}`;
  const again = folder ? "The same call again" : "deleteFile with this answer's left as paths";
  return {
    ...t,
    deleted: [...t.deleted, ...m.moved].slice(0, 50),
    files: m.moved.slice(0, 50),
    ...(m.moved.length > 50 ? { fileCount: m.moved.length } : {}),
    ...(m.changed.length ? { filesNote: `${fileWord(m.changed.length)} changed meanwhile (an upload) and stayed: ${m.changed.slice(0, 5).join(", ")}${m.changed.length > 5 ? ", ..." : ""}.` } : {}),
    ...(m.error ? { filesError: `Stopped after ${fileWord(m.moved.length)}: ${m.error} What moved is in this entry.` } : {}),
    ...(left.length || listCut
      ? {
          more: `${howMany} (${mbLabel(leftBytes)}${listCut ? " and more" : ""}) ${left.length === 1 && !listCut ? "is" : "are"} still there${m.error ? "" : `: one call moves at most ${TRASH_STEP_FILES} files and ${TRASH_STEP_BYTES / 1024 / 1024} MB`}. ${again} puts the next ones in the trash, in an entry of their own.`,
          ...(folder ? {} : { left })
        }
      : {})
  };
}

/** A document entry's count of files and the paths the change wrote
 *  (addedFiles: its undo takes them away again) */
export function noteEntryFiles(sql: any, entryId: string, o: { files?: number; addedFiles?: string[] }) {
  const row = [...sql.exec("SELECT data FROM trash WHERE id = ?", entryId)][0] as Pick<TrashRow, "data"> | undefined;
  if (!row) return;
  const data = trashData(row);
  const added = [...new Set([...(Array.isArray(data.addedFiles) ? data.addedFiles : []), ...(o.addedFiles || [])])].slice(0, 1000);
  sql.exec("UPDATE trash SET data = ? WHERE id = ?", JSON.stringify({ ...data, files: (Number(data.files) || 0) + (o.files || 0), ...(added.length ? { addedFiles: added } : {}) }), entryId);
}

/** Documents into an existing document entry (as trashDocuments keeps
 *  them: content, where it came from), gone from the documents. */
export function moveDocsIntoEntry(sql: any, entryId: string, ids: string[]): number {
  const row = [...sql.exec("SELECT data FROM trash WHERE id = ? AND kind = 'document'", entryId)][0] as Pick<TrashRow, "data"> | undefined;
  if (!row) return 0;
  const titles: string[] = [];
  for (const id of new Set(ids)) {
    const d = [...sql.exec("SELECT id, title, content, created_at FROM document WHERE id = ?", id)][0] as { id: string; title: string; content: string; created_at: string } | undefined;
    if (!d) continue;
    const source = ([...sql.exec("SELECT host FROM document_source WHERE id = ?", id)][0] as { host?: string } | undefined)?.host ?? null;
    sql.exec("INSERT INTO trash_document (trash_id, id, title, content, created_at, source) VALUES (?, ?, ?, ?, ?, ?)", entryId, d.id, d.title, d.content, d.created_at, source);
    sql.exec("DELETE FROM document WHERE id = ?", d.id);
    titles.push(String(d.title));
  }
  if (titles.length) {
    const data = trashData(row);
    const all = [...(Array.isArray(data.titles) ? data.titles : []), ...titles];
    sql.exec("UPDATE trash SET data = ? WHERE id = ?", JSON.stringify({ ...data, count: (Number(data.count) || 0) + titles.length, titles: all.slice(0, 20) }), entryId);
  }
  return titles.length;
}

/** A document entry's binary files back at their paths. First, a file now
 *  at any path the entry touches (its documents' and files' paths, and
 *  what its change wrote) goes to a trash entry of its own: nothing is
 *  lost, and what comes back is the state from before. */
/** The paths an entry keeps under its own prefix (R2's listing decides,
 *  not the entry's counts) */
async function bundleFiles(env: DocFilesEnv, companyId: string, entryId: string): Promise<string[]> {
  const prefix = bundlePrefix(companyId, entryId);
  const kept: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const r = await env.FILES!.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
    for (const o of r.objects) kept.push(o.key.slice(prefix.length));
    if (!r.truncated) return kept;
    cursor = (r as { cursor?: string }).cursor;
    if (!cursor) return kept;
  }
}

async function restoreDocFilesOf(sql: any, env: DocFilesEnv, companyId: string, row: TrashRow, docTitles: string[], kept: string[]): Promise<{ back: string[]; left: string[]; replacedTrashId?: string }> {
  if (!env.FILES) return { back: [], left: [] };
  const prefix = bundlePrefix(companyId, row.id);
  const index = fileIndex(env, companyId);
  const data = trashData(row);
  const added = data.replace && Array.isArray(data.addedFiles) ? (data.addedFiles as unknown[]).map(String) : [];
  const touched = [...new Set([...kept, ...docTitles, ...added])].filter((p) => !docFilePathError(p));
  let aside: { id: string; n: number } | null = null;
  for (const path of touched) {
    const at = filesPrefix(companyId) + path;
    const there = await env.FILES.head(at);
    if (!there) continue;
    // (an earlier try's copy of what comes back)
    const from = kept.includes(path) ? await env.FILES.head(prefix + path) : null;
    if (from && isCopyOf(there, from)) continue;
    aside ??= { id: addTrash(sql, { kind: "document", name: `files replaced by the restore of ${row.name.slice(0, 200)}`, data: { count: 0, titles: [] }, by: "ai" }).id, n: 0 };
    if ((await trashDocFilesInto(env, companyId, aside.id, [path])).length) aside.n++;
  }
  const back: string[] = [];
  const left: string[] = [];
  for (const path of kept) {
    const m = await moveObject(env, prefix + path, filesPrefix(companyId) + path, { index, onlyIfAbsent: true, resume: true });
    if (m && typeof m === "object") back.push(path);
    else if (m) left.push(path);
  }
  if (aside) {
    if (aside.n) noteEntryFiles(sql, aside.id, { files: aside.n });
    else sql.exec("DELETE FROM trash WHERE id = ?", aside.id);
  }
  return { back, left, ...(aside?.n ? { replacedTrashId: aside.id } : {}) };
}

/** A document entry's binary files deleted for good (its purge). */
export async function purgeDocFilesOf(env: DocFilesEnv, companyId: string, entryId: string, onSize?: (delta: number) => void): Promise<number> {
  if (!env.FILES) return 0;
  const prefix = bundlePrefix(companyId, entryId);
  const index = fileIndex(env, companyId);
  let n = 0;
  for (;;) {
    const r = await env.FILES.list({ prefix, limit: 1000 });
    const keys = r.objects.map((o) => o.key);
    if (keys.length) {
      await env.FILES.delete(keys);
      await forgetObjects(index, keys);
      n += keys.length;
      // The storage they were billed for goes now (as a file's delete)
      const bytes = r.objects.reduce((t, o) => t + o.size, 0);
      if (bytes) onSize?.(-bytes);
    }
    if (!r.truncated || !keys.length) return n;
  }
}

/** How old a copy in the trash folder that nothing lists is before it is
 *  logged: older than the trash keeps anything */
const UNLISTED_MS = (TRASH_DAYS + 1) * 86400_000;
/** Ids logged one by one per company and run; the total has them all */
const UNLISTED_LINES = 100;
/** Copies in the company's trash folder that no entry has: logged, never
 *  deleted. One can be a file's only copy: before 26 Dec 2026 a delete took
 *  the original away before it wrote the entry. In the company DO (the
 *  reconcile asks, files-cron.ts). An id any entry mentions, or a large
 *  upload still has (mcp-upload-large.ts "~<id>", "!<id>"), is listed. The
 *  log has the key up to the id (a file's path in an entry stays out). */
export async function unlistedTrash(d: { sql: any; env: DocFilesEnv; companyId: string }, now = Date.now()): Promise<string[]> {
  const bucket = d.env.FILES;
  if (!bucket) return [];
  const prefix = `${d.companyId}/trash/`;
  const listed = async (id: string) =>
    [...d.sql.exec("SELECT 1 FROM trash WHERE id = ? OR instr(data, ?) > 0 LIMIT 1", id, id)].length > 0 ||
    !!(await d.env.DB.prepare("SELECT 1 AS x FROM mcp_upload_part WHERE trash_id IN (?1, ?2) LIMIT 1").bind("~" + id, "!" + id).first());
  /** By id; null: listed */
  const found = new Map<string, { files: number; bytes: number; days: number } | null>();
  let cursor: string | undefined;
  do {
    const r = await bucket.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
    for (const o of r.objects) {
      const id = o.key.slice(prefix.length).split("/")[0];
      const age = now - o.uploaded.getTime();
      if (!id || age <= UNLISTED_MS) continue;
      if (!found.has(id)) found.set(id, (await listed(id)) ? null : { files: 0, bytes: 0, days: 0 });
      const f = found.get(id);
      if (!f) continue;
      f.files++;
      f.bytes += o.size;
      f.days = Math.max(f.days, Math.floor(age / 86400_000));
    }
    cursor = r.truncated ? (r as { cursor?: string }).cursor : undefined;
  } while (cursor);
  const out = [...found].flatMap(([id, f]) => (f ? [{ id, ...f }] : []));
  for (const { id, ...f } of out.slice(0, UNLISTED_LINES)) console.log(JSON.stringify({ trash_unlisted: d.companyId, key: prefix + id, ...f }));
  if (out.length) {
    // (entries 0: the company has old copies and no trash entry at all)
    const entries = Number(([...d.sql.exec("SELECT COUNT(*) AS n FROM trash")] as { n: number }[])[0]?.n) || 0;
    console.log(JSON.stringify({ trash_unlisted_total: d.companyId, copies: out.length, files: out.reduce((t, f) => t + f.files, 0), bytes: out.reduce((t, f) => t + f.bytes, 0), entries }));
  }
  return out.map((f) => f.id);
}

/** The document trash (trash.ts DOCUMENT_TRASH) with the binary files of
 *  an entry: back with its documents, gone with its purge; and a base64
 *  document from before that comes back becomes its file. */
export function withDocFiles(h: TrashHandler, sql: any, env: DocFilesEnv | undefined, companyId: string, onSize?: (delta: number) => void): TrashHandler {
  if (!env?.FILES) return h;
  return {
    async restore(row) {
      const binary = ([...sql.exec("SELECT id, title FROM trash_document WHERE trash_id = ?", row.id)] as { id: string; title: string }[]).filter((r) => isDocFilePath(String(r.title)));
      const data = trashData(row);
      const kept = await bundleFiles(env, companyId, row.id);
      const withFiles = binary.length || kept.length || (data.replace && Array.isArray(data.addedFiles) && data.addedFiles.length);
      if (!withFiles) return h.restore(row);
      // The files first: where a document from before comes back, the file
      // there now steps aside (else it would still win)
      const files = await restoreDocFilesOf(sql, env, companyId, row, binary.map((r) => String(r.title)), kept);
      // (its path taken again meanwhile: the entry stays, with that file)
      if (files.left.length) return { error: `${files.left[0]}${files.left.length > 1 ? ` and ${files.left.length - 1} more` : ""} changed meanwhile (an upload), so ${files.left.length > 1 ? "they stay" : "it stays"} in the trash. Restore again.` };
      const out = await h.restore(row);
      if ("error" in out) return out;
      // Documents from before the files: their files now (best effort: one
      // that can't move stays a document, the cron's move tries again)
      for (const r of binary) {
        const x = await docToFile({ sql, env, companyId, onSize }, String(r.id)).catch((e) => ({ done: "failed" as const, reason: String((e as Error)?.message || e).slice(0, 200) }));
        if (x.done === "failed") console.error(JSON.stringify({ doc_file_not_moved: companyId, why: x.reason }));
      }
      const docs = Number(data.count) || 0;
      return {
        ...out,
        ...(docs || !files.back.length ? {} : { restored: `${files.back.length} file${files.back.length === 1 ? "" : "s"} (${files.back.slice(0, 3).join(", ")}${files.back.length > 3 ? ", ..." : ""})` }),
        ...(files.back.length ? { files: files.back.slice(0, 50) } : {}),
        ...(files.replacedTrashId ? { filesNote: `The files those paths had since are in the trash: restoreFromTrash {id: "${files.replacedTrashId}"} puts them back.` } : {})
      };
    },
    async purge(row) {
      await h.purge(row);
      await purgeDocFilesOf(env, companyId, row.id, onSize);
    }
  };
}

// ---------- A move to another company (move-steps.ts filesPage) ----------

/** One page of a folder's binary files copied to another company's folder
 *  (same bytes and type; the usage row counts for the new company), as
 *  copyAppFilesPage does for an app's files. People and their AI can save
 *  there during the move: such a file, newer than the old one, stays. */
export async function copyDocFilesPage(
  env: DocFilesEnv,
  o: { from: string; fromFolder: string; to: string; folder: string; cursor?: string | null; limit?: number; before?: string }
): Promise<{ copied: number; bytes: number; cursor: string | null }> {
  if (!env.FILES) return { copied: 0, bytes: 0, cursor: null };
  const fromPrefix = filesPrefix(o.from) + o.fromFolder.replace(/\/+$/, "") + "/";
  const toPrefix = filesPrefix(o.to) + o.folder.replace(/\/+$/, "") + "/";
  const list = await env.FILES.list({ prefix: fromPrefix, limit: Math.min(o.limit || 100, 500), ...(o.cursor ? { cursor: o.cursor } : {}) });
  const index = fileIndex(env, o.to);
  let copied = 0;
  let bytes = 0;
  for (const head of list.objects) {
    if (!isDocFilePath(head.key)) continue;
    const key = toPrefix + head.key.slice(fromPrefix.length);
    const there = await env.FILES.head(key);
    if (there && thereForMove(there, head, o.before)) continue;
    // (never over one saved there since that look)
    const obj = await copyForMove(env.FILES, head.key, key, there);
    if (!obj) continue;
    await index.put([{ key, size: obj.size, ver: newVer() }]);
    copied++;
    bytes += obj.size;
  }
  return { copied, bytes, cursor: list.truncated ? ((list as { cursor?: string }).cursor ?? null) : null };
}

/** What one page of a whole company's files copies at most (like
 *  files-cron.ts COPY_PAGE_BYTES, smaller: a call of its own has ~25 s);
 *  tests set it small */
export const COMPANY_FILES_PAGE = { bytes: 64 * 1024 * 1024 };

/** One page of all of a company's files (<companyId>/files/, every kind:
 *  what is left after its apps moved) to another company, a whole
 *  company's move (mcp-move-company.ts). Each in its own company's bucket
 *  (region-files.ts), so into an EU company's in the EU.
 *  A file there already is never replaced: the same bytes (etag) count as
 *  already there, other bytes as the new company's own (conflicts). */
export async function copyCompanyFilesPage(
  env: DocFilesEnv,
  o: { from: string; to: string; cursor?: string | null; limit?: number; maxBytes?: number }
): Promise<{ copied: number; bytes: number; already: number; conflicts: string[]; cursor: string | null }> {
  const out = { copied: 0, bytes: 0, already: 0, conflicts: [] as string[], cursor: null as string | null };
  if (!env.FILES) return out;
  const fromPrefix = filesPrefix(o.from);
  const toPrefix = filesPrefix(o.to);
  // The cursor is the last path done (R2's startAfter), so a page can stop at its bytes
  const list = await env.FILES.list({ prefix: fromPrefix, limit: Math.min(o.limit || 100, 500), ...(o.cursor ? { startAfter: fromPrefix + o.cursor } : {}) });
  const index = fileIndex(env, o.to);
  const maxBytes = o.maxBytes ?? COMPANY_FILES_PAGE.bytes;
  let last: string | null = null;
  let stopped = false;
  for (const head of list.objects) {
    // At most maxBytes copied a page (at least one file): one call stays near its time
    if (out.copied && out.bytes + head.size > maxBytes) {
      stopped = true;
      break;
    }
    const path = head.key.slice(fromPrefix.length);
    const key = toPrefix + path;
    last = path;
    const there = await env.FILES.head(key);
    if (there) {
      if (isCopyOf(there, head)) out.already++;
      else out.conflicts.push(path);
      continue;
    }
    const obj = await copyForMove(env.FILES, head.key, key);
    if (!obj) continue;
    await index.put([{ key, size: obj.size, ver: newVer() }]);
    out.copied++;
    out.bytes += obj.size;
  }
  out.cursor = stopped || list.truncated ? last : null;
  return out;
}
