// Files: large and binary files (PDF, zip, docx, xlsx, audio, video, ...) in
// R2 (binding FILES), next to the documents (text, in the company DO). Pure
// (the bucket and D1 are passed in), so scripts/files-test.ts runs it in
// Node with an in-memory R2.
//
// Keys, one folder per company and per app environment:
//
//   <companyId>/files/<path>                    company files: made for or
//                                               uploaded by the founder; the
//                                               dashboard lists them
//   <companyId>/apps/<app>/<env>/<path>         an app's files (env preview
//                                               or production, apart like
//                                               the app databases)
//
// Who reaches what:
// - a worker app: env.FILES (AppFiles in app-files.ts), its own
//   <app>/<env>/ folder only, through ScopedFiles below
// - an agent over MCP: listFiles, fileLink and deleteFile (mcp-files.ts)
//   call handleFilesApi in the company DO (/api/files/<path> and
//   /api/files/apps/<app>/<env>/<path>; 401 from the internet)
// - the founder: fileLink (a signed download link, mcp-files.ts); the
//   dashboard's own files route went in step 9 of research/mcp-only.md
// Nothing is public: an app serves a file itself if it wants to.
//
// Limits: MAX_FILE_BYTES per file; FILE_FREE_BYTES per company without a
// card (all its files and apps' files: one D1 file_object row per file, see
// Usage below); FILE_DAILY_OPS per company per day (D1 daily_cap, caps.ts;
// lifted and not counted once the company has paid, paid-limits.ts).
// A paid company (the card gate) has no fixed limit: its files are billed
// per byte and day from the wallet (usage.ts r2_byte_ms, Jan 9 Dec 2026:
// "all storage should be billed per mb per day, using the wallet"). Only
// while its monthly budget has stopped its apps (included amount used and
// the wallet empty, paused or at its cap) a write that grows its files is
// refused; replacing with smaller files and deleting always work, and
// nothing is ever deleted for it.
//
// Trash (trash.ts): a file the AI deletes (DELETE on the files API) is
// moved to <companyId>/trash/<trash id> and kept for TRASH_DAYS, still
// counted (and billed) until then; restoring moves it back (to "name (2).ext" when
// the path was taken meanwhile), purging deletes it. The founder's delete
// on the dashboard and an app's own env.FILES.delete are immediate.
//
// Cleanup: a deleted app's folder (both envs) and a deleted company's whole
// prefix are deleted in batches; the prefix waits in D1 file_cleanup until
// it is empty, so an interrupted cleanup is resumed by the cron. A new app
// can't take the name of one whose folder is still being deleted.

import { reserveDailyAmount, reserveDailyLimit } from "../../platform/caps";
import { isPaidCompany, payLifts } from "../../platform/paid-limits";
import { FILE_COMPANIES_SQL, companyFileBytes, countCompany, noFileTotal, recountCompany } from "../../platform/file-total";
import { readCapped } from "../../platform/net-guard";
import { BUDGET_STOPPED_METRIC, STORAGE_FULL_METRIC } from "../../platform/usage";
import type { TrashHandler } from "../../platform/trash";

const MB = 1024 * 1024;

export const FILES_API_PATH = "/api/files";
/** One file. (Cloudflare's own request limit is also 100 MB per upload.) */
export const MAX_FILE_BYTES = 100 * MB;
/** All files of a company without a card together (company files and its
 *  apps' files). A paid company has no fixed limit (billed per MB-day). */
export const FILE_FREE_BYTES = 100 * MB;
/** The limit for a tier: null when there is none (paid: billed by use). */
export const fileQuotaBytes = (tier: FilesTier): number | null => (tier === "paid" ? null : FILE_FREE_BYTES);
type Blocked = "stopped" | "full" | null;
/** What storageBlocked last read per company in this isolate (its month):
 *  kept while D1 can't be read */
const lastBlocked = new Map<string, { month: string; v: Blocked; at: number }>();
/** A put trusts "may grow" this long: an app that stores many files asks D1
 *  once, and a stop still holds within seconds (a lifted one at once) */
const BLOCKED_KEEP_MS = 10_000;
/** Forget what was kept (the tests). */
export const forgetBlocked = () => lastBlocked.clear();

/** Whether the company's files may grow now, as its company DO wrote it to
 *  D1 (company_usage, this month, app ""): "stopped", the month's budget
 *  has stopped its apps (BUDGET_STOPPED_METRIC); "full", its storage kept
 *  to the month's end would cost more than the budget can still pay
 *  (STORAGE_FULL_METRIC, apps.ts guardStorage); null: it may. When D1
 *  can't be read it is logged and the last answer this isolate read
 *  stands: a stop in force stays in force (fail closed). `keepMs`: a
 *  "may grow" not older than this is used as it is. */
export async function storageBlocked(db: D1Database, companyId: string, now = Date.now(), keepMs = 0): Promise<Blocked> {
  const month = new Date(now).toISOString().slice(0, 7);
  const known = lastBlocked.get(companyId);
  if (known && !known.v && known.month === month && now - known.at < keepMs) return null;
  try {
    const rows = await db
      .prepare("SELECT metric, amount FROM company_usage WHERE company_id = ? AND month = ? AND app = '' AND metric IN (?, ?)")
      .bind(companyId, month, BUDGET_STOPPED_METRIC, STORAGE_FULL_METRIC)
      .all<{ metric: string; amount: number }>();
    const on = (m: string) => (rows.results || []).some((r) => r.metric === m && Number(r.amount) > 0);
    const v: Blocked = on(BUDGET_STOPPED_METRIC) ? "stopped" : on(STORAGE_FULL_METRIC) ? "full" : null;
    if (lastBlocked.size > 10_000) lastBlocked.clear();
    lastBlocked.set(companyId, { month, v, at: now });
    return v;
  } catch (e) {
    console.error("files: budget stop not read", companyId, String(e).slice(0, 200));
    const last = lastBlocked.get(companyId);
    return last && last.month === month ? last.v : null;
  }
}
/** Why the files can't grow now (storageBlocked), for the 507 */
function blockedText(blocked: "stopped" | "full"): string {
  return blocked === "stopped"
    ? "This company's monthly budget is used (included amount, then the wallet: empty, paused or at its monthly cap), so its files can't grow now: the founder tops up the wallet or raises the cap (wallet), or delete files first. Nothing is deleted."
    : "This company's storage can't grow this month: what it holds, kept to the month's end, would cost more than its budget can still pay (the included amount, then the wallet). The founder tops up the wallet or raises its cap (wallet), or delete files first. Nothing is deleted.";
}
/** Per company per UTC day: reads (get, head, list) and writes (put,
 *  delete). Not for a paid company (paid-limits.ts): no limit, not counted.
 *  "paid" here is the tier: a card on file, nothing paid yet. */
export const FILE_DAILY_OPS = {
  free: { read: 1_000, write: 200 },
  paid: { read: 50_000, write: 5_000 }
} as const;
export const MAX_FILE_PATH = 400;
/** One name: what file systems allow, so a download or export keeps it */
const MAX_SEGMENT = 255;
const MAX_DEPTH = 12;
const MAX_LIST = 1000;
/** R2 keys: prefix and path together, in UTF-8 (R2 allows 1024 bytes) */
const MAX_KEY_BYTES = 850;

/** "1 GB", "100 MB" (for messages) */
export function sizeLabel(n: number): string {
  return n >= 1024 * MB ? `${Math.round((n / 1024 / MB) * 10) / 10} GB` : `${Math.round((n / MB) * 10) / 10} MB`;
}

export type FilesTier = "free" | "paid";
export type FilesEnv = "preview" | "production";
export type FileScope = { kind: "company" } | { kind: "app"; app: string; env: FilesEnv };

/** What the bindings give us (R2Bucket and D1Database, or fakes in the tests). */
export interface FilesBindings {
  FILES?: R2Bucket;
  DB: D1Database;
}

export class FilesError extends Error {
  constructor(
    public status: number,
    message: string,
    /** A refusal for the plan (paywall.ts): the MCP answer carries it */
    public paywall?: "storage"
  ) {
    super(message);
  }
}

// ---------- Names ----------

const COMPANY_ID = /^[A-Za-z0-9_-]{1,80}$/;
const APP_NAME = /^[a-z0-9-]{2,30}$/;
/** Letters and digits of any language, and . _ - ( ) + , = @ ~ and spaces
 *  inside a name; nothing that means something in a URL, a shell or HTML. */
const SEGMENT = /^[\p{L}\p{M}\p{N}._()+,=@~ -]+$/u;

export function validCompanyId(id: string): boolean {
  return COMPANY_ID.test(id);
}

function validAppSegment(app: string): boolean {
  return APP_NAME.test(app) && !app.includes("--") && !app.startsWith("-") && !app.endsWith("-");
}

/** Why this can't be a file path, or null. Relative ("reports/q3.pdf"): no
 *  leading or trailing "/", no empty, "." or ".." parts. */
export function filePathError(path: unknown): string | null {
  if (typeof path !== "string" || !path) return "Give a file path, e.g. reports/q3.pdf.";
  if (path.length > MAX_FILE_PATH) return `The path is longer than ${MAX_FILE_PATH} characters.`;
  if (path.startsWith("/")) return 'The path must not start with "/" (e.g. reports/q3.pdf).';
  if (path.endsWith("/")) return "That is a folder: give a file name.";
  const segs = path.split("/");
  if (segs.length > MAX_DEPTH) return `At most ${MAX_DEPTH} folders deep.`;
  for (const s of segs) {
    if (!s) return 'The path has an empty part ("//").';
    if (/^\.+$/.test(s)) return 'The path has a "." or ".." part.';
    if (s.length > MAX_SEGMENT) return `A file or folder name is longer than ${MAX_SEGMENT} characters.`;
    if (s.trim() !== s) return "A file or folder name starts or ends with a space.";
    if (!SEGMENT.test(s)) return `"${s.slice(0, 40)}" has characters a file name can't have: use letters, digits, spaces and . _ - ( ) + , = @ ~.`;
  }
  return null;
}

/** A folder: "" (the top) or a valid path ending in "/". */
export function folderError(prefix: unknown): string | null {
  if (prefix === "" || prefix === undefined || prefix === null) return null;
  if (typeof prefix !== "string" || !prefix.endsWith("/")) return 'A folder ends with "/", e.g. reports/.';
  return filePathError(prefix.slice(0, -1));
}

/** Company files can't be under apps/ (that is where app files are in the
 *  files API and the dashboard links). */
function companyPathError(path: string): string | null {
  return path === "apps" || path.startsWith("apps/") ? "apps/ is for app files (apps/<app>/<env>/<path>): use another folder." : null;
}

export function scopePrefix(companyId: string, scope: FileScope): string {
  if (!validCompanyId(companyId)) throw new FilesError(500, "Files: invalid company.");
  if (scope.kind === "company") return `${companyId}/files/`;
  if (!validAppSegment(scope.app) || (scope.env !== "preview" && scope.env !== "production")) throw new FilesError(400, "Files: invalid app or environment.");
  return `${companyId}/apps/${scope.app}/${scope.env}/`;
}

// ---------- Content types ----------

const TYPES: Record<string, string> = {
  pdf: "application/pdf",
  zip: "application/zip",
  gz: "application/gzip",
  tar: "application/x-tar",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  doc: "application/msword",
  xls: "application/vnd.ms-excel",
  ppt: "application/vnd.ms-powerpoint",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  csv: "text/csv",
  txt: "text/plain",
  md: "text/markdown",
  json: "application/json",
  html: "text/html",
  htm: "text/html",
  xml: "application/xml",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  epub: "application/epub+zip"
};

export function guessContentType(path: string): string {
  const ext = (path.match(/\.([a-z0-9]+)$/i)?.[1] || "").toLowerCase();
  return TYPES[ext] || "application/octet-stream";
}

const CONTENT_TYPE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(\s*;\s*[a-z0-9_.-]+=("[^"\r\n]*"|[a-z0-9_.-]+))*$/i;

/** A given content type if it is a sane one, else the guess from the name. */
function contentTypeFor(path: string, given: unknown, strict: boolean): string {
  if (given === undefined || given === null || given === "") return guessContentType(path);
  const t = String(given).trim();
  if (t.length <= 150 && CONTENT_TYPE.test(t)) return t;
  if (strict) throw new FilesError(400, "contentType must be a media type such as application/pdf.");
  return guessContentType(path);
}

// ---------- Usage (D1) ----------

// One row per stored file (file_object): the quota is the sum of a
// company's rows (kept in file_total), checked and written in one INSERT (atomic in D1), so
// concurrent puts and deletes can't over- or under-count: a delete removes
// the row (whoever deletes first), a replacement overwrites it. A row is
// written before the R2 put (the reservation) and put back if the put fails;
// a crash in between is corrected by reconcileFileUsage (cron).

const newVer = () => [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");

interface Reservation {
  key: string;
  ver: string;
  old: { size: number; ver: string } | null;
}

/** Count `size` bytes for this key (replacing what it counted before), if
 *  the company stays within its quota. A smaller replacement always fits.
 *  Null: over the quota. Throws when D1 fails (writes stop then). quota
 *  null: no limit (a paid company, billed per MB-day). One round trip to
 *  D1 then, and no sum either way (file_total): a put costs the same with
 *  10 or 650,000 files. */
async function reserveObject(db: D1Database, companyId: string, key: string, size: number, quota: number | null): Promise<Reservation | null> {
  const ver = newVer();
  const was = (o?: { size: number | null; ver: string | null } | null) => (o && o.ver !== null ? { size: Number(o.size), ver: String(o.ver) } : null);
  if (quota === null) {
    const [old] = await db.batch<{ size: number; ver: string }>([
      db.prepare("SELECT size, ver FROM file_object WHERE key = ?").bind(key),
      db
        .prepare(
          `INSERT INTO file_object (key, company_id, size, ver, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT(key) DO UPDATE SET size = excluded.size, ver = excluded.ver, updated_at = excluded.updated_at`
        )
        .bind(key, companyId, size, ver, new Date().toISOString())
    ]);
    return { key, ver, old: was(old.results?.[0]) };
  }
  // The company's other files: its total less what this key counts now. A
  // company not counted yet is counted first; without a total the sum is
  // NULL and nothing fits
  let others = "(SELECT bytes FROM file_total WHERE company_id = ?2) - COALESCE((SELECT size FROM file_object WHERE key = ?1 AND company_id = ?2), 0)";
  let old: { size: number | null; ver: string | null; counted?: number } | null;
  try {
    old = await db
      .prepare(`SELECT o.size, o.ver, EXISTS (SELECT 1 FROM file_total WHERE company_id = ?2) AS counted FROM (SELECT 1) LEFT JOIN file_object o ON o.key = ?1`)
      .bind(key, companyId)
      .first();
    if (!old?.counted) await countCompany(db, companyId);
  } catch (e) {
    if (!noFileTotal(e)) throw e;
    // Before migration 0120
    others = "(SELECT COALESCE(SUM(size), 0) FROM file_object WHERE company_id = ?2 AND key != ?1)";
    old = await db.prepare("SELECT size, ver FROM file_object WHERE key = ?").bind(key).first();
  }
  const row = await db
    .prepare(
      `INSERT INTO file_object (key, company_id, size, ver, updated_at)
       SELECT ?1, ?2, ?3, ?4, ?5
       WHERE ?3 <= ?6 - (${others})
          OR ?3 <= COALESCE((SELECT size FROM file_object WHERE key = ?1), -1)
       ON CONFLICT(key) DO UPDATE SET size = excluded.size, ver = excluded.ver, updated_at = excluded.updated_at
       RETURNING ver`
    )
    .bind(key, companyId, size, ver, new Date().toISOString(), quota)
    .first<{ ver: string }>();
  return row ? { key, ver, old: was(old) } : null;
}

/** A put failed: what the key counted before comes back, unless another
 *  write changed the row meanwhile. */
async function rollbackObject(db: D1Database, r: Reservation): Promise<void> {
  try {
    if (r.old) {
      await db.prepare("UPDATE file_object SET size = ?, ver = ?, updated_at = ? WHERE key = ? AND ver = ?").bind(r.old.size, r.old.ver, new Date().toISOString(), r.key, r.ver).run();
    } else {
      await db.prepare("DELETE FROM file_object WHERE key = ? AND ver = ?").bind(r.key, r.ver).run();
    }
  } catch (e) {
    console.error("files: rollback failed", String(e).slice(0, 200));
  }
}

/** The key is gone: its row too (only one caller gets it back). */
async function forgetObject(db: D1Database, key: string): Promise<number> {
  try {
    const row = await db.prepare("DELETE FROM file_object WHERE key = ? RETURNING size").bind(key).first<{ size: number }>();
    return Number(row?.size) || 0;
  } catch (e) {
    console.error("files: forget failed", String(e).slice(0, 200));
    return 0;
  }
}

/** Forget many keys (D1 takes at most 100 bound values per query). */
async function forgetObjects(db: D1Database, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 90) {
    const part = keys.slice(i, i + 90);
    try {
      await db.prepare(`DELETE FROM file_object WHERE key IN (${part.map(() => "?").join(", ")})`).bind(...part).run();
    } catch (e) {
      console.error("files: forget failed", String(e).slice(0, 200));
    }
  }
}

export async function usedBytes(db: D1Database, companyId: string): Promise<number> {
  return companyFileBytes(db, companyId).catch(() => 0);
}

// ---------- Bodies ----------

/** A stream that errors when it carries more or fewer bytes than declared.
 *  beforeEnd: awaited before its last bytes go on; throwing, the stream
 *  fails and nothing is stored (what the path held stays). */
export function exactly(stream: ReadableStream, size: number, beforeEnd?: () => Promise<void>): ReadableStream {
  let seen = 0;
  const counted = stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      async transform(chunk, ctl) {
        seen += chunk.byteLength;
        if (seen === size) await beforeEnd?.();
        if (seen > size) ctl.error(new FilesError(413, `The body is larger than the size given (${size} bytes).`));
        else ctl.enqueue(chunk);
      },
      flush(ctl) {
        if (seen !== size) ctl.error(new FilesError(400, `The body has ${seen} bytes, not the size given (${size}).`));
      }
    })
  );
  // R2 needs a known length for a stream (workerd's FixedLengthStream)
  const FLS = (globalThis as any).FixedLengthStream;
  if (!FLS) return counted;
  const fixed = new FLS(size);
  counted.pipeTo(fixed.writable).catch(() => {});
  return fixed.readable;
}

interface Body {
  value: Uint8Array | ReadableStream;
  size: number;
}

/** What put() takes: text, bytes, or a stream with its size. */
function toBody(body: unknown, size: unknown, beforeEnd?: () => Promise<void>): Body {
  if (typeof body === "string") {
    const b = new TextEncoder().encode(body);
    return { value: b, size: b.byteLength };
  }
  if (body instanceof ArrayBuffer) return { value: new Uint8Array(body), size: body.byteLength };
  if (ArrayBuffer.isView(body)) return { value: new Uint8Array(body.buffer, body.byteOffset, body.byteLength), size: body.byteLength };
  if (body && typeof (body as ReadableStream).getReader === "function") {
    const n = Number(size);
    if (size === undefined || size === null || !Number.isInteger(n) || n < 0) {
      throw new FilesError(411, "A stream needs its size: put(path, stream, { size }) (e.g. the request's Content-Length), or pass text or bytes.");
    }
    if (n > MAX_FILE_BYTES) throw new FilesError(413, `A file can be at most ${MAX_FILE_BYTES / MB} MB.`);
    return { value: exactly(body as ReadableStream, n, beforeEnd), size: n };
  }
  if (body && typeof (body as Blob).stream === "function" && typeof (body as Blob).size === "number") {
    const blob = body as Blob;
    if (blob.size > MAX_FILE_BYTES) throw new FilesError(413, `A file can be at most ${MAX_FILE_BYTES / MB} MB.`);
    return { value: exactly(blob.stream(), blob.size, beforeEnd), size: blob.size };
  }
  throw new FilesError(400, "put() takes text, an ArrayBuffer or Uint8Array, or a ReadableStream with { size }.");
}

// ---------- One folder of one company ----------

export interface FileInfo {
  path: string;
  size: number;
  contentType: string;
  uploaded: Date;
  /** R2's etag: changes when the file is replaced */
  etag?: string;
}
export interface FileBody extends FileInfo {
  body: ReadableStream;
}
/** One path of putMany: stored (its size, and what the path held before:
 *  null when it held nothing or isn't known), or why not */
export type PutManyResult = { path: string; ok: true; size: number; old: number | null } | { path: string; ok: false; error: FilesError };
export interface FileList {
  files: FileInfo[];
  /** With folders: true, the subfolders directly in the prefix ("a/b/") */
  folders?: string[];
  truncated: boolean;
  cursor?: string;
}

export interface ScopedFilesOptions {
  bucket: R2Bucket;
  db: D1Database;
  companyId: string;
  tier: FilesTier;
  scope: FileScope;
  /** The company's files grew (+) or shrank (-) by this many bytes (a put,
   *  a delete): storage is billed from the new size at once (apps.ts
   *  noteFilesDelta, or usageBuffer.addFiles from a worker) */
  onSize?: (delta: number) => void;
  /** The app was deleted: it stores nothing any more (asked when a put
   *  starts and before a stream's last bytes). A file stored after the
   *  app went would outlive it, and the next app of the name would get it */
  appGone?: () => boolean | Promise<boolean>;
}

/** The files of one company in one scope (its company files, or one app
 *  environment). Every key it touches starts with its prefix: a path is
 *  checked before it is joined, so nothing can reach another folder. */
export class ScopedFiles {
  readonly prefix: string;
  constructor(private o: ScopedFilesOptions) {
    this.prefix = scopePrefix(o.companyId, o.scope);
  }

  /** The R2 key of a path (NFC, so "é" typed two ways is one file). */
  private key(raw: unknown): string {
    const path = typeof raw === "string" ? raw.normalize("NFC") : raw;
    const bad = filePathError(path) || (this.o.scope.kind === "company" ? companyPathError(String(path)) : null);
    if (bad) throw new FilesError(400, bad);
    const key = this.prefix + path;
    if (new TextEncoder().encode(key).byteLength > MAX_KEY_BYTES) throw new FilesError(400, "The path is too long (letters outside A-Z count more).");
    return key;
  }

  /** One operation of today's limit (FILE_DAILY_OPS). A paid company has no
   *  daily limit, so nothing is counted: a busy app's reads would all be
   *  writes to one row of the central D1, and a D1 hiccup a 429. What stops
   *  a runaway app of a paid company: FILE_OPS_PER_REQUEST in its sandbox,
   *  APP_LIMITS.subRequests per run, and the metering of each operation
   *  (app-files.ts), which ends at its monthly budget and wallet cap. */
  async op(kind: "read" | "write") {
    if (await isPaidCompany(this.o.db, this.o.companyId)) return;
    const limit = FILE_DAILY_OPS[this.o.tier][kind];
    if (!(await reserveDailyLimit(this.o.db, `files_${kind}:${this.o.companyId}`, limit))) {
      throw new FilesError(429, `The daily limit of ${limit} file ${kind === "read" ? "reads" : "writes"} is reached. Try again tomorrow.${payLifts()}`);
    }
  }

  /** A read and its place in today's limit, side by side: the limit is kept
   *  in a database far from most visitors. Over it, what was read is let go. */
  private async read<T>(get: () => Promise<T>): Promise<T> {
    const got = get();
    try {
      await this.op("read");
    } catch (e) {
      got.then((o) => (o as Partial<R2ObjectBody> | null)?.body?.cancel()).catch(() => {});
      throw e;
    }
    return got;
  }

  private info(o: R2Object): FileInfo {
    return {
      path: o.key.slice(this.prefix.length),
      size: o.size,
      contentType: o.httpMetadata?.contentType || guessContentType(o.key),
      uploaded: o.uploaded,
      ...(o.httpEtag ? { etag: o.httpEtag } : {})
    };
  }

  async head(path: string): Promise<FileInfo | null> {
    const key = this.key(path);
    const o = await this.read(() => this.o.bucket.head(key));
    return o ? this.info(o) : null;
  }

  /** ifMatch: only that version (an etag as head and get give it); another one answers null */
  async get(path: string, options: { range?: { offset?: number; length?: number; suffix?: number }; ifMatch?: string } = {}): Promise<(FileBody & { range?: unknown }) | null> {
    const key = this.key(path);
    const range = options?.range;
    if (range !== undefined) {
      const nums = Object.entries(range || {});
      if (!range || typeof range !== "object" || !nums.length || nums.some(([k, v]) => !["offset", "length", "suffix"].includes(k) || !Number.isInteger(v) || (v as number) < 0)) {
        throw new FilesError(400, "range is { offset, length } or { suffix } with whole numbers.");
      }
    }
    const ifMatch = options?.ifMatch;
    const o = await this.read(() => this.o.bucket.get(key, range || ifMatch ? { ...(range ? { range: range as R2Range } : {}), ...(ifMatch ? { onlyIf: new Headers({ "if-match": ifMatch }) } : {}) } : undefined));
    if (!o) return null;
    // The precondition failed: R2 answers the object without its body
    if (ifMatch && !("body" in o)) return null;
    return { ...this.info(o), body: (o as R2ObjectBody).body, ...(range ? { range: (o as any).range } : {}) };
  }

  async list(options: { prefix?: string; cursor?: string; limit?: number; folders?: boolean } = {}): Promise<FileList> {
    const sub = typeof options?.prefix === "string" ? options.prefix.normalize("NFC") : options?.prefix ?? "";
    // A folder ("reports/"), or the start of paths ("reports/q", the R2
    // adapter's prefixes: app-runtime.ts R2_JS)
    const bad = typeof sub === "string" && sub && !sub.endsWith("/") ? filePathError(sub) : folderError(sub);
    if (bad) throw new FilesError(400, bad);
    const limit = Math.min(Math.max(1, Math.floor(Number(options?.limit) || MAX_LIST)), MAX_LIST);
    const r = await this.read(() =>
      this.o.bucket.list({
        prefix: this.prefix + sub,
        limit,
        ...(options?.cursor ? { cursor: String(options.cursor) } : {}),
        ...(options?.folders ? { delimiter: "/" } : {}),
        include: ["httpMetadata"]
      } as R2ListOptions)
    );
    return {
      files: r.objects.map((o) => this.info(o)),
      ...(options?.folders ? { folders: (r.delimitedPrefixes || []).map((p) => p.slice(this.prefix.length)) } : {}),
      truncated: r.truncated,
      ...(r.truncated && (r as any).cursor ? { cursor: (r as any).cursor as string } : {})
    };
  }

  /** Store a file (replacing one at that path). The quota counts the
   *  difference with the file it replaces. */
  async put(path: string, body: unknown, options: { contentType?: string; size?: number } = {}): Promise<FileInfo> {
    const key = this.key(path);
    const contentType = contentTypeFor(path, options?.contentType, true);
    const still = async () => {
      if (await this.o.appGone?.()) throw new FilesError(409, "The app was deleted, so the file wasn't stored.");
    };
    const b = toBody(body, options?.size, still);
    if (b.size > MAX_FILE_BYTES) throw new FilesError(413, `A file can be at most ${MAX_FILE_BYTES / MB} MB.`);
    const cancel = () => {
      if (b.value instanceof ReadableStream) b.value.cancel().catch(() => {});
    };
    await still().catch((e) => {
      cancel();
      throw e;
    });
    await this.op("write");
    // Free: the fixed limit. Paid: none (billed per MB-day). Either way,
    // while the budget has stopped the apps or can't pay for more storage
    // this month the files can't grow (smaller replacements still fit)
    const fixed = fileQuotaBytes(this.o.tier);
    let blocked: Blocked;
    let quota: number | null;
    let r: Reservation | null;
    try {
      blocked = await storageBlocked(this.o.db, this.o.companyId, Date.now(), BLOCKED_KEEP_MS);
      // (no limit: null, reserveObject then sums nothing)
      quota = blocked ? Math.min(fixed ?? Number.MAX_SAFE_INTEGER, await usedBytes(this.o.db, this.o.companyId)) : fixed;
      r = await reserveObject(this.o.db, this.o.companyId, key, b.size, quota);
    } catch (e) {
      cancel();
      console.error("files: quota check failed", String(e).slice(0, 200));
      throw new FilesError(503, "The file couldn't be stored right now. Try again.");
    }
    if (!r) {
      cancel();
      throw new FilesError(
        507,
        blocked
          ? blockedText(blocked)
          : `The files of this company would be over ${sizeLabel(quota ?? 0)}: delete files first (deleted files count until they leave the trash after 7 days; the founder can delete them for good in the Trash box).`,
        this.o.tier === "paid" || blocked ? undefined : "storage"
      );
    }
    let stored: R2Object;
    try {
      stored = await this.o.bucket.put(key, b.value as any, { httpMetadata: { contentType } });
    } catch (e) {
      await rollbackObject(this.o.db, r);
      if (e instanceof FilesError) throw e;
      throw new FilesError(500, `The file couldn't be stored: ${String((e as Error)?.message || e).slice(0, 200)}`);
    }
    this.sized(b.size - (r.old?.size ?? 0));
    return this.info(stored);
  }

  /** Many files at once (bulk imports, app-import-runner.ts), with the
   *  checks of put but its bookkeeping once for all of them: the storage
   *  guard read once, what the paths held read in one D1 batch, the bodies
   *  put `concurrency` at a time, then their rows written in one D1 batch
   *  (after the puts: a put that failed leaves its row as it was; a crash
   *  between a put and the rows is corrected by reconcileFileUsage), and
   *  one size change for the billing. The daily write count: lifted for a
   *  paid company (not counted), else reserved for all at once. The budget
   *  stopped or storage full (storageBlocked): nothing is stored, each path
   *  gets put's 507 (put by put would sum the company's files for each, a
   *  few subrequests a path). The free tier's fixed limit: each file goes
   *  through put itself. Never throws: each path's result. */
  async putMany(items: { path: string; body: Uint8Array | ReadableStream; size: number; contentType?: string }[], o: { concurrency?: number } = {}): Promise<PutManyResult[]> {
    const out: PutManyResult[] = items.map((x) => ({ path: x.path, ok: false, error: new FilesError(500, "Not stored.") }));
    const fail = (i: number, e: unknown) => {
      const x = items[i];
      if (x.body instanceof ReadableStream) x.body.cancel().catch(() => {});
      out[i] = { path: x.path, ok: false, error: e instanceof FilesError ? e : new FilesError(500, `The file couldn't be stored: ${String((e as Error)?.message || e).slice(0, 200)}`) };
    };
    const one = async (i: number) => {
      try {
        const info = await this.put(items[i].path, items[i].body, { size: items[i].size, contentType: contentTypeFor(items[i].path, items[i].contentType, false) });
        out[i] = { path: items[i].path, ok: true, size: info.size, old: null };
      } catch (e) {
        fail(i, e);
      }
    };
    const pool = async (idx: number[], fn: (i: number) => Promise<void>) => {
      let next = 0;
      const n = Math.max(1, Math.min(o.concurrency ?? 4, idx.length));
      await Promise.all(Array.from({ length: n }, async () => {
        while (next < idx.length) await fn(idx[next++]);
      }));
    };
    if (!items.length) return out;
    let blocked: Blocked;
    let paid = false;
    try {
      blocked = await storageBlocked(this.o.db, this.o.companyId);
      if (!blocked && fileQuotaBytes(this.o.tier) === null) paid = await isPaidCompany(this.o.db, this.o.companyId);
    } catch (e) {
      items.forEach((_, i) => fail(i, new FilesError(503, "The files couldn't be stored right now. Try again.")));
      return out;
    }
    // The files can't grow now: none of them (the import pauses)
    if (blocked) {
      const text = blockedText(blocked);
      items.forEach((_, i) => fail(i, new FilesError(507, text)));
      return out;
    }
    // A fixed limit to check: each by itself, as put does it
    if (fileQuotaBytes(this.o.tier) !== null) {
      await pool(items.map((_, i) => i), one);
      return out;
    }
    const keys: (string | null)[] = items.map((x, i) => {
      try {
        if (!(Number.isInteger(x.size) && x.size >= 0)) throw new FilesError(411, "A file needs its size.");
        if (x.size > MAX_FILE_BYTES) throw new FilesError(413, `A file can be at most ${MAX_FILE_BYTES / MB} MB.`);
        return this.key(x.path);
      } catch (e) {
        fail(i, e);
        return null;
      }
    });
    const todo = keys.map((k, i) => (k ? i : -1)).filter((i) => i >= 0);
    if (!todo.length) return out;
    if (!paid && !(await reserveDailyAmount(this.o.db, `files_write:${this.o.companyId}`, todo.length, FILE_DAILY_OPS[this.o.tier].write))) {
      todo.forEach((i) => fail(i, new FilesError(429, `The daily limit of ${FILE_DAILY_OPS[this.o.tier].write} file writes is reached. Try again tomorrow.${payLifts()}`)));
      return out;
    }
    // What the paths held (the size change), one batch
    const old = new Map<string, number>();
    try {
      const want = [...new Set(todo.map((i) => keys[i]!))];
      const stmts = [];
      for (let j = 0; j < want.length; j += 90) {
        const part = want.slice(j, j + 90);
        stmts.push(this.o.db.prepare(`SELECT key, size FROM file_object WHERE key IN (${part.map(() => "?").join(", ")})`).bind(...part));
      }
      for (const r of await this.o.db.batch<{ key: string; size: number }>(stmts)) for (const row of r.results || []) old.set(String(row.key), Number(row.size) || 0);
    } catch (e) {
      console.error("files: putMany read failed", String(e).slice(0, 200));
      todo.forEach((i) => fail(i, new FilesError(503, "The files couldn't be stored right now. Try again.")));
      return out;
    }
    const stored: number[] = [];
    await pool(todo, async (i) => {
      const x = items[i];
      try {
        const b = toBody(x.body, x.size);
        await this.o.bucket.put(keys[i]!, b.value as any, { httpMetadata: { contentType: contentTypeFor(x.path, x.contentType, false) } });
        out[i] = { path: x.path, ok: true, size: b.size, old: old.has(keys[i]!) ? old.get(keys[i]!)! : null };
        stored.push(i);
      } catch (e) {
        fail(i, e);
      }
    });
    if (!stored.length) return out;
    // Their rows, one batch (the last put of a key wins)
    const now = new Date().toISOString();
    const rows = new Map<string, number>();
    for (const i of stored) rows.set(keys[i]!, items[i].size);
    const list = [...rows];
    const stmts = [];
    for (let j = 0; j < list.length; j += 20) {
      const part = list.slice(j, j + 20);
      stmts.push(
        this.o.db
          .prepare(
            `INSERT INTO file_object (key, company_id, size, ver, updated_at) VALUES ${part.map(() => "(?, ?, ?, ?, ?)").join(", ")}
             ON CONFLICT(key) DO UPDATE SET size = excluded.size, ver = excluded.ver, updated_at = excluded.updated_at`
          )
          .bind(...part.flatMap(([k, size]) => [k, this.o.companyId, size, newVer(), now]))
      );
    }
    try {
      await this.o.db.batch(stmts);
    } catch (e) {
      console.error("files: putMany rows not written (reconcileFileUsage corrects them)", String(e).slice(0, 200));
    }
    let delta = 0;
    for (const [k, size] of rows) delta += size - (old.get(k) ?? 0);
    this.sized(delta);
    return out;
  }

  /** Which of these paths hold a file of the size given (bulk imports:
   *  what is here already): their rows in one D1 batch, then R2's head of
   *  each row of that size (its etag; a row without its file isn't held).
   *  heads: R2 calls made. Throws when D1 fails. */
  async held(items: { path: string; size: number }[], concurrency = 6): Promise<{ files: Map<string, { size: number; etag?: string }>; heads: number }> {
    const files = new Map<string, { size: number; etag?: string }>();
    const byKey = new Map<string, { path: string; size: number }>();
    for (const x of items) {
      try {
        byKey.set(this.key(x.path), x);
      } catch {}
    }
    const want = [...byKey.keys()];
    if (!want.length) return { files, heads: 0 };
    const stmts = [];
    for (let j = 0; j < want.length; j += 90) {
      const part = want.slice(j, j + 90);
      stmts.push(this.o.db.prepare(`SELECT key, size FROM file_object WHERE key IN (${part.map(() => "?").join(", ")})`).bind(...part));
    }
    const same: string[] = [];
    for (const r of await this.o.db.batch<{ key: string; size: number }>(stmts)) for (const row of r.results || []) if (Number(row.size) === byKey.get(String(row.key))?.size) same.push(String(row.key));
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.max(1, Math.min(concurrency, same.length)) }, async () => {
        while (next < same.length) {
          const key = same[next++];
          const o = await this.o.bucket.head(key);
          if (o) files.set(byKey.get(key)!.path, { size: o.size, ...(o.etag || o.httpEtag ? { etag: o.etag || o.httpEtag } : {}) });
        }
      })
    );
    return { files, heads: same.length };
  }

  /** Tell the billing of a size change (never fails the operation). */
  private sized(delta: number) {
    if (!delta || !this.o.onSize) return;
    try {
      this.o.onSize(delta);
    } catch (e) {
      console.error("files: size change not reported", String(e).slice(0, 200));
    }
  }

  async delete(path: string): Promise<boolean> {
    const key = this.key(path);
    await this.op("write");
    const old = await this.o.bucket.head(key);
    if (old) await this.o.bucket.delete(key);
    // Whoever deletes first removes the row; a stale row goes too
    await forgetObject(this.o.db, key);
    if (old) this.sized(-old.size);
    return !!old;
  }

  /** Move a file to the trash (trashFileKey): the same bytes, type and
   *  usage row under the trash key. Null when there is no such file. */
  async trash(path: string, id: string): Promise<TrashedFile | null> {
    const key = this.key(path);
    const to = trashFileKey(this.o.companyId, id);
    await this.op("write");
    const moved = await moveObject({ FILES: this.o.bucket, DB: this.o.db }, key, to);
    if (!moved || moved === "taken") return null;
    return {
      id,
      scope: this.o.scope,
      path: key.slice(this.prefix.length),
      key: to,
      size: moved.size,
      contentType: moved.httpMetadata?.contentType || guessContentType(key)
    };
  }

  /** Copy a file of the same company (another scope may be the source):
   *  on the server, so it works for files larger than bash can carry. */
  async copyFrom(source: ScopedFiles, from: string, to: string): Promise<FileInfo> {
    const got = await source.get(from);
    if (!got) throw new FilesError(404, `No file ${from}.`);
    return this.put(to, got.body, { size: got.size, contentType: got.contentType });
  }
}

// ---------- Paths in URLs (bash API and dashboard routes) ----------

export interface FilesTarget {
  scope: FileScope;
  /** A file path, or a folder ("" or ending in "/") */
  path: string;
  folder: boolean;
}

/** "/reports/q3.pdf", "/apps/shop/production/img/a.png", "/", "/reports/"
 *  (raw, %-encoded) to a scope and path. */
export function parseFilesTarget(rest: string): FilesTarget | { error: string } {
  if (rest && !rest.startsWith("/")) return { error: "Not found." };
  let segs: string[];
  try {
    segs = rest.split("/").slice(1).map((s) => decodeURIComponent(s).normalize("NFC"));
  } catch {
    return { error: "The path isn't valid URL encoding." };
  }
  if (segs.some((s) => s.includes("/"))) return { error: 'Write folders with a plain "/", not %2F.' };
  const folder = !segs.length || segs[segs.length - 1] === "";
  let scope: FileScope = { kind: "company" };
  if (segs[0] === "apps") {
    const [, app, env] = segs;
    if (!app || !env || segs.length < 4 || !validAppSegment(app) || (env !== "preview" && env !== "production")) {
      return { error: "App files are at apps/<app>/<env>/<path>, with env preview or production (e.g. apps/shop/production/videos/intro.mp4)." };
    }
    scope = { kind: "app", app, env };
    segs = segs.slice(3);
  }
  const path = segs.join("/");
  const bad = folder ? folderError(path) : filePathError(path);
  if (bad) return { error: bad };
  return { scope, path, folder };
}

const json = (status: number, data: Record<string, unknown>) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });

const errorResponse = (e: unknown): Response => {
  if (e instanceof FilesError) return json(e.status, { error: e.message });
  console.error("files: failed", String((e as Error)?.stack || e).slice(0, 300));
  return json(500, { error: "Something went wrong with the files. Try again." });
};

const infoJson = (f: FileInfo) => ({ path: f.path, size: f.size, contentType: f.contentType, uploaded: new Date(f.uploaded).toISOString() });

/** Who calls the files API from bash: one company, decided by the run. */
export interface FilesCaller {
  companyId: string;
  tier: FilesTier;
  /** Only existing apps get files; what is stored under another name can be
   *  listed, read and deleted (a move there refuses until it is gone) */
  hasApp?: (name: string) => boolean;
  /** Company files changed (the dashboard refreshes) */
  onChange?: () => void;
  /** The files' size changed by this many bytes (ScopedFilesOptions.onSize) */
  onSize?: (delta: number) => void;
  /** DELETE moves the file to the trash, and this records it (trash.ts);
   *  without it a DELETE is immediate */
  trash?: (f: TrashedFile) => { id: string; line: string; purgeAt: string };
  /** Why another file may not be deleted now (a run's budget), or null */
  trashAllowed?: () => string | null;
}

function scoped(env: FilesBindings, caller: Pick<FilesCaller, "companyId" | "tier" | "onSize" | "hasApp">, scope: FileScope): ScopedFiles {
  if (!env.FILES) throw new FilesError(503, "Files aren't available right now.");
  return new ScopedFiles({ bucket: env.FILES, db: env.DB, companyId: caller.companyId, tier: caller.tier, scope, onSize: caller.onSize, appGone: () => scope.kind === "app" && !!caller.hasApp && !caller.hasApp(scope.app) });
}

/** A request body as one file: the body itself, or the first file of a
 *  multipart form (curl -F file=@x.pdf). */
async function uploadBody(request: Request, path: string): Promise<{ bytes: Uint8Array; contentType: string }> {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > MAX_FILE_BYTES + 64 * 1024) throw new FilesError(413, `A file can be at most ${MAX_FILE_BYTES / MB} MB.`);
  const tooLarge = new FilesError(413, `A file can be at most ${MAX_FILE_BYTES / MB} MB.`);
  const raw = await readCapped(request, MAX_FILE_BYTES + 64 * 1024, () => tooLarge);
  const type = (request.headers.get("content-type") || "").toLowerCase();
  if (type.startsWith("multipart/form-data")) {
    let form: FormData;
    try {
      form = await new Response(raw, { headers: { "content-type": request.headers.get("content-type") || "" } }).formData();
    } catch {
      throw new FilesError(400, "Couldn't read the form. Upload the file as the body: curl -sS -T /tmp/x.pdf <url>.");
    }
    const file = [...form.values()].find((v): v is File => typeof v === "object" && v !== null && "arrayBuffer" in (v as any));
    if (!file) throw new FilesError(400, "The form has no file. Use curl -sS -T /tmp/x.pdf <url>.");
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength > MAX_FILE_BYTES) throw tooLarge;
    return { bytes, contentType: contentTypeFor(path, file.type, false) };
  }
  if (raw.byteLength > MAX_FILE_BYTES) throw tooLarge;
  // curl -d sends form encoding; that's never the file's own type
  const own = type && !type.startsWith("application/x-www-form-urlencoded") ? request.headers.get("content-type") : null;
  return { bytes: raw, contentType: contentTypeFor(path, own, false) };
}

/** RFC 5987 value: also ( ) ' * ! encoded */
const rfc5987 = (s: string) => encodeURIComponent(s).replace(/['()*!]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

/** A file as a response (HEAD: f without a body). attachment: the
 *  founder's download (no other site, *.openpolsia.app or another
 *  *.openpolsia.com host, may embed or read it). */
export function download(f: FileInfo & { body?: ReadableStream }, opts: { attachment?: boolean }): Response {
  const headers = new Headers({
    "Content-Type": f.contentType,
    "Content-Length": String(f.size),
    "Last-Modified": new Date(f.uploaded).toUTCString(),
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff"
  });
  if (opts.attachment) {
    const name = f.path.split("/").pop() || "file";
    const ascii = name.replace(/[^A-Za-z0-9._ -]/g, "_");
    headers.set("Content-Disposition", `attachment; filename="${ascii}"; filename*=UTF-8''${rfc5987(name)}`);
    // Never runs as a page, whatever its type
    headers.set("Content-Security-Policy", "sandbox; default-src 'none'");
    headers.set("Cross-Origin-Resource-Policy", "same-origin");
  }
  return new Response(f.body ?? null, { headers });
}

/**
 * The files API, answered in-process for one company (mcp-files.ts calls
 * it in the company DO; the company AI's bash called it with curl):
 *   GET    /api/files/<path>            download
 *   GET    /api/files/<folder>/         the folder as JSON (?all=1: every file below it)
 *   PUT    /api/files/<path>            upload (the body, or a multipart file)
 *   PUT    /api/files/<path> + X-Copy-From: <path or apps/<app>/<env>/<path>>   copy on the server
 *   DELETE /api/files/<path>
 * and the same under /api/files/apps/<app>/<env>/.
 */
export async function handleFilesApi(env: FilesBindings, caller: FilesCaller, request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== FILES_API_PATH && !url.pathname.startsWith(FILES_API_PATH + "/")) return json(404, { error: "Not found." });
  const t = parseFilesTarget(url.pathname.slice(FILES_API_PATH.length) || "/");
  if ("error" in t) return json(400, { error: t.error });
  const appMissing = (s: FileScope) => s.kind === "app" && caller.hasApp && !caller.hasApp(s.app);
  const method = request.method.toUpperCase();
  try {
    if (t.scope.kind === "app" && appMissing(t.scope) && (method === "PUT" || method === "POST" || !(await appFilesSize(env, caller.companyId, t.scope.app)).files)) return json(404, { error: `No app named "${t.scope.app}".` });
    const files = scoped(env, caller, t.scope);
    if (method === "GET" || method === "HEAD") {
      if (t.folder) {
        const all = url.searchParams.get("all") === "1";
        const out = await files.list({ prefix: t.path, cursor: url.searchParams.get("cursor") || undefined, limit: Number(url.searchParams.get("limit")) || undefined, folders: !all });
        return json(200, {
          folder: (t.scope.kind === "app" ? `apps/${t.scope.app}/${t.scope.env}/` : "") + t.path,
          files: out.files.map(infoJson),
          ...(out.folders ? { folders: out.folders } : {}),
          truncated: out.truncated,
          ...(out.cursor ? { cursor: out.cursor, next: `?cursor=${encodeURIComponent(out.cursor)}${all ? "&all=1" : ""}` } : {})
        });
      }
      const f = method === "HEAD" ? await files.head(t.path) : await files.get(t.path);
      if (!f) return json(404, { error: `No file ${t.path}.` });
      return download(f, {});
    }
    if (method === "PUT" || method === "POST") {
      if (t.folder) return json(400, { error: "Give a file name to upload to (the path ends with a folder)." });
      const copy = request.headers.get("x-copy-from");
      let saved: FileInfo;
      if (copy) {
        request.body?.cancel().catch(() => {});
        const src = parseFilesTarget("/" + copy.trim().replace(/^\/+/, ""));
        if ("error" in src) return json(400, { error: `X-Copy-From: ${src.error}` });
        if (src.folder) return json(400, { error: "X-Copy-From must be a file, not a folder." });
        if (appMissing(src.scope)) return json(404, { error: `No app named "${(src.scope as { app: string }).app}".` });
        saved = await files.copyFrom(scoped(env, caller, src.scope), src.path, t.path);
      } else {
        const { bytes, contentType } = await uploadBody(request, t.path);
        saved = await files.put(t.path, bytes, { contentType });
      }
      if (t.scope.kind === "company") caller.onChange?.();
      return json(200, {
        saved: infoJson(saved),
        ...(t.scope.kind === "company" ? { note: "Saved in company files: the founder sees it on their dashboard (Documents, Files). Point them there; don't send a public link." } : {})
      });
    }
    if (method === "DELETE") {
      if (t.folder) return json(400, { error: "Delete files one by one (give a file path)." });
      if (caller.trash) {
        if (!(await files.head(t.path))) return json(404, { error: `No file ${t.path}.` });
        const refused = caller.trashAllowed?.();
        if (refused) return json(429, { error: refused });
        const moved = await files.trash(t.path, crypto.randomUUID());
        if (!moved) return json(404, { error: `No file ${t.path}.` });
        const item = caller.trash(moved);
        if (t.scope.kind === "company") caller.onChange?.();
        return json(200, {
          deleted: trashedFileName(moved),
          trashed: [{ id: item.id, line: item.line }],
          note: `In the trash until ${item.purgeAt.slice(0, 10)} (it still counts toward the company's files, and their storage, until then); restoreFromTrash {id: "${item.id}"} puts it back.`
        });
      }
      const deleted = await files.delete(t.path);
      if (!deleted) return json(404, { error: `No file ${t.path}.` });
      if (t.scope.kind === "company") caller.onChange?.();
      return json(200, { deleted: t.path });
    }
    return json(405, { error: "Use GET (download, or list a folder ending in /), PUT (upload: curl -T file), or DELETE." });
  } catch (e) {
    return errorResponse(e);
  }
}

/** From the public internet: refused (the API is answered in-process only). */
export function publicFilesResponse(): Response {
  return json(401, { error: "The OpenPolsia files API isn't public. Apps use env.FILES; in Claude, use listFiles and fileLink." });
}

// ---------- Trash (trash.ts) ----------

export interface TrashedFile {
  id: string;
  scope: FileScope;
  /** The path in its scope */
  path: string;
  /** Where it is kept: trashFileKey */
  key: string;
  size: number;
  contentType: string;
}

const TRASH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Where a trashed file is kept: <companyId>/trash/<trash id>. */
export function trashFileKey(companyId: string, id: string): string {
  if (!validCompanyId(companyId) || !TRASH_ID.test(id)) throw new FilesError(500, "Files: invalid trash entry.");
  return `${companyId}/trash/${id}`;
}

/** "reports/q3.pdf", "apps/shop/production/img/a.png" (as the files API names it). */
export function trashedFileName(f: Pick<TrashedFile, "scope" | "path">): string {
  return (f.scope.kind === "app" ? `apps/${f.scope.app}/${f.scope.env}/` : "") + f.path;
}

/** Move an object to another key of the same company: copy (bytes and
 *  type), the usage row with it (same size, so the quota doesn't change),
 *  then delete the old key. Null when there is nothing at `from`. */
export async function moveObject(env: FilesBindings, from: string, to: string, opts: { onlyIfAbsent?: boolean } = {}): Promise<R2Object | null | "taken"> {
  if (!env.FILES) throw new FilesError(503, "Files aren't available right now.");
  const bucket = env.FILES;
  const o = await bucket.get(from);
  if (!o) return null;
  const httpMetadata = { contentType: o.httpMetadata?.contentType || guessContentType(from) };
  let stored: R2Object | null;
  if (opts.onlyIfAbsent) {
    // Never over a file written meanwhile: a conditional put (If-None-Match:
    // *) returns null when the key exists. Should R2 refuse the condition,
    // the put goes ahead without it (the check before it still holds)
    try {
      stored = await bucket.put(to, exactly((o as R2ObjectBody).body, o.size), { httpMetadata, onlyIf: new Headers({ "If-None-Match": "*" }) });
    } catch (e) {
      if (e instanceof FilesError) throw e;
      const again = await bucket.get(from);
      if (!again) return null;
      stored = await bucket.put(to, exactly((again as R2ObjectBody).body, again.size), { httpMetadata });
    }
    if (!stored) return "taken";
  } else {
    stored = await bucket.put(to, exactly((o as R2ObjectBody).body, o.size), { httpMetadata });
  }
  try {
    // Not UPDATE OR REPLACE: the row it replaces would leave without its
    // trigger (file_total, 0120). What `to` counted goes only when there is
    // a row to take its place
    await env.DB.batch([
      env.DB.prepare("DELETE FROM file_object WHERE key = ?1 AND ?1 != ?2 AND EXISTS (SELECT 1 FROM file_object WHERE key = ?2)").bind(to, from),
      env.DB.prepare("UPDATE file_object SET key = ?, updated_at = ? WHERE key = ?").bind(to, new Date().toISOString(), from)
    ]);
  } catch (e) {
    // The cron's reconcile corrects the row
    console.error("files: usage row not moved", String(e).slice(0, 200));
  }
  await env.FILES.delete(from);
  return stored;
}

/** The trash's handler for files (trash.ts). Every key it touches is this
 *  company's: the entry's own trash key, and a path in a scope of this
 *  company. `appHere`: the app exists, or is in the trash itself (its
 *  file stays in the trash until the app is back: stored now, it would
 *  outlive the app). */
export function fileTrashHandler(env: FilesBindings, companyId: string, appHere: (name: string) => boolean | "trashed"): TrashHandler {
  const entry = (row: { id: string; data: string }) => {
    let d: any = {};
    try {
      d = JSON.parse(row.data || "{}");
    } catch {}
    const key = trashFileKey(companyId, row.id);
    if (d.key !== key) throw new FilesError(400, "This trash entry isn't a file of this company.");
    const scope = d.scope as FileScope;
    const prefix = scopePrefix(companyId, scope);
    const path = String(d.path || "");
    const bad = filePathError(path);
    if (bad) throw new FilesError(400, bad);
    return { key, scope, prefix, path };
  };
  return {
    async restore(row) {
      if (!env.FILES) return { error: "Files aren't available right now." };
      let e;
      try {
        e = entry(row);
      } catch (err) {
        return { error: String((err as Error)?.message || err) };
      }
      const here = e.scope.kind !== "app" || appHere(e.scope.app);
      if (e.scope.kind === "app" && here === "trashed") return { error: `The app ${e.scope.app} is in the trash: restore the app first, then this file.` };
      if (e.scope.kind === "app" && !here) return { error: `The app ${e.scope.app} doesn't exist anymore, so its file can't come back.` };
      if (!(await env.FILES.head(e.key))) return { error: "The file isn't in the trash anymore." };
      // Its path, or "name (2).ext" when a file took it meanwhile (also
      // between the look and the write: the write is conditional)
      const slash = e.path.lastIndexOf("/");
      const file = e.path.slice(slash + 1);
      const dot = file.lastIndexOf(".");
      const [base, ext] = dot > 0 ? [file.slice(0, dot), file.slice(dot)] : [file, ""];
      for (let n = 1; n <= 20; n++) {
        const path = n === 1 ? e.path : `${e.path.slice(0, slash + 1)}${base} (${n})${ext}`;
        // With " (2)" it may pass a limit: then nobody could open or delete it
        if (filePathError(path) || new TextEncoder().encode(e.prefix + path).byteLength > MAX_KEY_BYTES) return { error: "A newer file has this name, and the name is too long to add a number: rename or delete the newer one first." };
        if (await env.FILES.head(e.prefix + path)) continue;
        const moved = await moveObject(env, e.key, e.prefix + path, { onlyIfAbsent: true });
        if (moved === "taken") continue;
        if (!moved) return { error: "The file isn't in the trash anymore." };
        const name = trashedFileName({ scope: e.scope, path });
        return { restored: `file ${name}`, path: name, ...(path !== e.path ? { note: `A newer file has the old name, so it came back as ${name}.` } : {}) };
      }
      return { error: "There are already many files with this name: rename or delete one first." };
    },
    async purge(row) {
      if (!env.FILES) throw new Error("Files aren't available right now.");
      let key: string;
      try {
        key = entry(row).key;
      } catch {
        // Not a file of this company: nothing of ours to delete
        return;
      }
      await env.FILES.delete(key);
      await forgetObject(env.DB, key);
    }
  };
}

// ---------- Cleanup ----------

/** The prefixes cleanup may delete: a whole company, or one app (both envs). */
export function cleanupPrefix(companyId: string, app?: string): string {
  if (!validCompanyId(companyId)) throw new FilesError(500, "Files: invalid company.");
  if (app === undefined) return `${companyId}/`;
  if (!validAppSegment(app)) throw new FilesError(500, "Files: invalid app.");
  return `${companyId}/apps/${app}/`;
}
const CLEANUP_PREFIX = /^[A-Za-z0-9_-]{1,80}\/(apps\/[a-z0-9-]{2,30}\/)?$/;

/** Delete everything under a prefix, in batches of 1000 (safe to repeat
 *  after an interruption), and their usage rows as they go. until (ms):
 *  files stored after it stay. */
export async function deleteFilesUnder(env: FilesBindings, prefix: string, opts: { maxBatches?: number; until?: number } = {}): Promise<{ deleted: number; done: boolean }> {
  if (!CLEANUP_PREFIX.test(prefix)) throw new Error(`files cleanup: refusing prefix ${JSON.stringify(prefix)}`);
  if (!env.FILES) return { deleted: 0, done: false };
  let deleted = 0;
  let startAfter: string | undefined;
  for (let i = 0; i < (opts.maxBatches ?? 50); i++) {
    const r = await env.FILES.list({ prefix, limit: MAX_LIST, ...(startAfter ? { startAfter } : {}) });
    const keys = r.objects.filter((o) => !(o.uploaded.getTime() > (opts.until ?? Infinity))).map((o) => o.key);
    if (keys.length) {
      await env.FILES.delete(keys);
      deleted += keys.length;
      await forgetObjects(env.DB, keys);
    }
    if (!r.truncated) return { deleted, done: true };
    startAfter = r.objects.at(-1)?.key;
  }
  return { deleted, done: false };
}

/** Remember a prefix to delete (before anything is deleted), so the cron
 *  finishes it if this request doesn't. at: when the app went; files stored
 *  since are the next app's and stay. */
export async function queueFilesCleanup(db: D1Database, prefix: string, at = new Date().toISOString()): Promise<void> {
  if (!CLEANUP_PREFIX.test(prefix)) throw new Error(`files cleanup: refusing prefix ${JSON.stringify(prefix)}`);
  await db.prepare("INSERT OR IGNORE INTO file_cleanup (prefix, company_id, created_at) VALUES (?, ?, ?)").bind(prefix, prefix.slice(0, prefix.indexOf("/")), at).run();
}

/** Is an app's folder still being deleted? Then no new app may take its
 *  name yet (it would lose its files, or find the old ones). */
export async function filesCleanupPending(db: D1Database | undefined, companyId: string, app: string): Promise<boolean> {
  if (!db) return false;
  try {
    return !!(await db.prepare("SELECT 1 AS x FROM file_cleanup WHERE prefix = ?").bind(cleanupPrefix(companyId, app)).first());
  } catch (e) {
    console.error("files: cleanup check failed", String(e).slice(0, 200));
    return false;
  }
}

/** What an app stored this long after it went is still its own (requests
 *  that were running, the clocks of D1 and R2). */
const CLEANUP_LATE_MS = 60_000;

/** After an error, wait longer each time: 15 minutes, doubling, at most a day. */
const cleanupBackoffMs = (attempts: number) => Math.min(15 * 60_000 * 2 ** Math.max(0, attempts), 24 * 3600_000);

/** Delete a queued prefix now; done: the queue entry and the usage rows go.
 *  A whole company's prefix is only deleted once its company row is gone,
 *  also from the trash (a queue entry for a company that exists is dropped). */
export async function runFilesCleanup(env: FilesBindings, prefix: string, opts: { maxBatches?: number } = {}): Promise<{ deleted: number; done: boolean; skipped?: boolean }> {
  const companyId = prefix.slice(0, prefix.indexOf("/"));
  if (prefix === `${companyId}/`) {
    let exists = true;
    try {
      exists = !!(await env.DB.prepare(`SELECT 1 AS x FROM "company" WHERE id = ?1 UNION ALL SELECT 1 FROM company_trash WHERE company_id = ?1`).bind(companyId).first());
    } catch (e) {
      console.error("files: company check failed", String(e).slice(0, 200));
    }
    if (exists) {
      console.error(JSON.stringify({ files_cleanup_skipped: "company still exists", company: companyId }));
      await env.DB.prepare("DELETE FROM file_cleanup WHERE prefix = ?").bind(prefix).run().catch(() => {});
      return { deleted: 0, done: false, skipped: true };
    }
  }
  let out: { deleted: number; done: boolean };
  let until: number | undefined;
  try {
    const row = prefix === `${companyId}/` ? null : await env.DB.prepare("SELECT created_at FROM file_cleanup WHERE prefix = ?").bind(prefix).first<{ created_at: string }>();
    if (row) until = Date.parse(row.created_at) + CLEANUP_LATE_MS;
    out = await deleteFilesUnder(env, prefix, { ...opts, until });
  } catch (e) {
    const row = await env.DB.prepare("SELECT attempts FROM file_cleanup WHERE prefix = ?").bind(prefix).first<{ attempts: number }>().catch(() => null);
    const attempts = Number(row?.attempts) || 0;
    await env.DB.prepare("UPDATE file_cleanup SET attempts = ?, next_at = ? WHERE prefix = ?")
      .bind(attempts + 1, new Date(Date.now() + cleanupBackoffMs(attempts)).toISOString(), prefix)
      .run()
      .catch(() => {});
    throw e;
  }
  if (out.done) {
    await env.DB.prepare("DELETE FROM file_cleanup WHERE prefix = ?").bind(prefix).run().catch(() => {});
    // Rows of keys R2 no longer lists (a put that was still running)
    await env.DB.prepare("DELETE FROM file_object WHERE company_id = ? AND substr(key, 1, ?) = ? AND updated_at <= ?").bind(companyId, prefix.length, prefix, until === undefined ? "9" : new Date(until).toISOString()).run().catch(() => {});
    if (prefix === `${companyId}/`) await env.DB.prepare("DELETE FROM file_reconcile WHERE company_id = ?").bind(companyId).run().catch(() => {});
  }
  return out;
}

/** Queue and start: app deleted (at: queueFilesCleanup), company deleted
 *  (after its row is gone). Never throws. */
export async function cleanupFiles(env: FilesBindings, prefix: string, at?: string): Promise<void> {
  try {
    await queueFilesCleanup(env.DB, prefix, at);
    const out = await runFilesCleanup(env, prefix);
    console.log(JSON.stringify({ files_cleanup: prefix.split("/").length > 2 ? "app" : "company", deleted: out.deleted, done: out.done, ...(out.skipped ? { skipped: true } : {}) }));
  } catch (e) {
    console.error("files cleanup failed", String(e).slice(0, 200));
  }
}

/** Cron: finish the cleanups that were interrupted (oldest first; one that
 *  failed waits, see cleanupBackoffMs). */
export async function sweepFileCleanups(env: FilesBindings, maxPrefixes = 20): Promise<void> {
  if (!env.FILES) return;
  const { results } = await env.DB.prepare("SELECT prefix FROM file_cleanup WHERE next_at IS NULL OR next_at <= ? ORDER BY created_at LIMIT ?").bind(new Date().toISOString(), maxPrefixes).all<{ prefix: string }>();
  for (const r of results || []) {
    try {
      await runFilesCleanup(env, r.prefix, { maxBatches: 20 });
    } catch (e) {
      console.error("files cleanup sweep failed", String(e).slice(0, 200));
    }
  }
}

// ---------- Reconcile (cron) ----------

/** Rows written in the last minutes are left alone (a put may be running). */
const RECONCILE_GRACE_MS = 10 * 60_000;
/** A company too large to check file by file is counted again this often. */
const RECOUNT_LARGE_MS = 86400_000;

/** Correct the usage rows of a few companies from what R2 really holds
 *  (a put that crashed after its reservation, concurrent replacements):
 *  the companies checked longest ago first. A company with more than
 *  maxObjects files is skipped (and marked checked). Then the company's
 *  total (file_total) is counted again and a difference logged; for those
 *  large ones at most once a day, and one per run. */
export async function reconcileFileUsage(env: FilesBindings, opts: { companies?: number; maxObjects?: number; now?: number } = {}): Promise<{ company: string; fixed: number }[]> {
  if (!env.FILES) return [];
  const bucket = env.FILES;
  const now = opts.now ?? Date.now();
  const { results } = await env.DB.prepare(`SELECT o.company_id FROM (${FILE_COMPANIES_SQL}) o LEFT JOIN file_reconcile r ON r.company_id = o.company_id ORDER BY r.checked_at IS NOT NULL, r.checked_at LIMIT ?`)
    .bind(opts.companies ?? 3)
    .all<{ company_id: string }>();
  let large = 0;
  const out: { company: string; fixed: number }[] = [];
  for (const { company_id: companyId } of results || []) {
    if (!validCompanyId(companyId)) continue;
    const prefix = `${companyId}/`;
    const inR2 = new Map<string, number>();
    let cursor: string | undefined;
    let tooMany = false;
    for (;;) {
      const r = await bucket.list({ prefix, limit: MAX_LIST, ...(cursor ? { cursor } : {}) });
      for (const o of r.objects) inR2.set(o.key, o.size);
      if (inR2.size > (opts.maxObjects ?? 20_000)) {
        tooMany = true;
        break;
      }
      if (!r.truncated) break;
      cursor = (r as any).cursor;
      if (!cursor) break;
    }
    let fixed = 0;
    if (!tooMany) {
      const rows = (await env.DB.prepare("SELECT key, size, updated_at FROM file_object WHERE company_id = ?").bind(companyId).all<{ key: string; size: number; updated_at: string }>()).results || [];
      const settled = (r: { updated_at: string }) => now - Date.parse(r.updated_at) > RECONCILE_GRACE_MS;
      const stamp = new Date(now).toISOString();
      const seen = new Set<string>();
      for (const row of rows) {
        seen.add(row.key);
        if (!settled(row)) continue;
        const size = inR2.get(row.key);
        if (size === undefined) {
          await env.DB.prepare("DELETE FROM file_object WHERE key = ? AND updated_at = ?").bind(row.key, row.updated_at).run();
          fixed++;
        } else if (size !== Number(row.size)) {
          await env.DB.prepare("UPDATE file_object SET size = ?, updated_at = ? WHERE key = ? AND updated_at = ?").bind(size, stamp, row.key, row.updated_at).run();
          fixed++;
        }
      }
      for (const [key, size] of inR2) {
        if (seen.has(key)) continue;
        await env.DB.prepare("INSERT OR IGNORE INTO file_object (key, company_id, size, ver, updated_at) VALUES (?, ?, ?, 'reconciled', ?)").bind(key, companyId, size, stamp).run();
        fixed++;
      }
    }
    try {
      const at = await env.DB.prepare("SELECT counted_at FROM file_total WHERE company_id = ?").bind(companyId).first<{ counted_at: string }>();
      if (!tooMany || !at || (now - Date.parse(at.counted_at) >= RECOUNT_LARGE_MS && !large++)) {
        const off = await recountCompany(env.DB, companyId, now);
        if (off) console.error(JSON.stringify({ file_total_off: companyId, files: off.files, bytes: off.bytes }));
      }
    } catch (e) {
      // (before migration 0120: no totals.) The files were checked: the
      // company is done, the next ones still get their turn
      if (!noFileTotal(e)) console.error("files reconcile: total not counted", companyId, String(e).slice(0, 200));
    }
    await env.DB.prepare("INSERT INTO file_reconcile (company_id, checked_at) VALUES (?, ?) ON CONFLICT(company_id) DO UPDATE SET checked_at = excluded.checked_at")
      .bind(companyId, new Date(now).toISOString())
      .run();
    if (fixed) console.log(JSON.stringify({ files_reconciled: companyId, fixed }));
    out.push({ company: companyId, fixed });
  }
  return out;
}

// ---------- A move to another company (app-move.ts, mcp-move.ts) ----------

/** What an app's files (both environments, its R2 buckets too) hold now. */
export async function appFilesSize(env: FilesBindings, companyId: string, app: string): Promise<{ files: number; bytes: number }> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM file_object WHERE key >= ? AND key < ?")
    .bind(cleanupPrefix(companyId, app), cleanupPrefix(companyId, app).slice(0, -1) + "0")
    .first<{ n: number; b: number }>();
  return { files: Number(row?.n) || 0, bytes: Number(row?.b) || 0 };
}

/** One page of an app's files copied to the same app in another company
 *  (same paths, type and bytes; the usage row counts for the new company).
 *  onlyChanged: a later pass copies only what is missing there or newer
 *  here (written during the copy). The old company's files stay (its trash
 *  deletes them after 7 days). Bypasses the daily limits: a move is one
 *  operation of the platform, checked against the quota before it starts. */
export async function copyAppFilesPage(
  env: FilesBindings,
  o: { from: string; fromApp: string; to: string; app: string; cursor?: string | null; onlyChanged?: boolean; limit?: number }
): Promise<{ copied: number; bytes: number; cursor: string | null }> {
  if (!env.FILES) return { copied: 0, bytes: 0, cursor: null };
  const fromPrefix = cleanupPrefix(o.from, o.fromApp);
  const toPrefix = cleanupPrefix(o.to, o.app);
  const list = await env.FILES.list({ prefix: fromPrefix, limit: Math.min(o.limit || 100, 500), ...(o.cursor ? { cursor: o.cursor } : {}) });
  let copied = 0;
  let bytes = 0;
  for (const head of list.objects) {
    const key = toPrefix + head.key.slice(fromPrefix.length);
    if (o.onlyChanged) {
      const there = await env.FILES.head(key);
      // Copied already, or written there since (never overwritten by an older one)
      if (there && there.uploaded.getTime() >= head.uploaded.getTime()) continue;
    }
    const obj = await env.FILES.get(head.key);
    if (!obj) continue;
    await env.FILES.put(key, obj.body, { httpMetadata: obj.httpMetadata });
    await env.DB.prepare(
      `INSERT INTO file_object (key, company_id, size, ver, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET company_id = excluded.company_id, size = excluded.size, ver = excluded.ver, updated_at = excluded.updated_at`
    )
      .bind(key, o.to, obj.size, newVer(), new Date().toISOString())
      .run();
    copied++;
    bytes += obj.size;
  }
  return { copied, bytes, cursor: list.truncated ? list.cursor : null };
}
