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
// - the AI's bash: https://openpolsia.com/api/files/<path> and
//   .../api/files/apps/<app>/<env>/<path> (handleFilesApi, answered
//   in-process by bash-routes.ts for its company; 401 from the internet)
// - the founder: /api/company/:id/files/... on the dashboard
//   (handleOwnerFilesRoute: signed in, owner, same-origin writes)
// Nothing is public: an app serves a file itself if it wants to.
//
// Limits: MAX_FILE_BYTES per file, FILE_QUOTA_BYTES per company (all its
// files and apps' files, counted in D1 file_usage on every put and delete),
// FILE_DAILY_OPS per company per day (D1 daily_cap, caps.ts).
//
// Cleanup: a deleted app's folder (both envs) and a deleted company's whole
// prefix are deleted in batches; the prefix waits in D1 file_cleanup until
// it is empty, so an interrupted cleanup is resumed by the cron.

import { reserveDailyLimit } from "./caps";
import { readCapped } from "./net-guard";

const MB = 1024 * 1024;

export const FILES_API_PATH = "/api/files";
/** One file. (Cloudflare's own request limit is also 100 MB per upload.) */
export const MAX_FILE_BYTES = 100 * MB;
/** All files of a company together (company files and its apps' files). */
export const FILE_QUOTA_BYTES = { free: 100 * MB, paid: 1024 * MB } as const;
/** Per company per UTC day: reads (get, head, list) and writes (put, delete). */
export const FILE_DAILY_OPS = {
  free: { read: 1_000, write: 200 },
  paid: { read: 50_000, write: 5_000 }
} as const;
export const MAX_FILE_PATH = 400;
const MAX_SEGMENT = 120;
const MAX_DEPTH = 12;
const MAX_LIST = 1000;
/** Shown on the dashboard */
export const DASHBOARD_COMPANY_FILES = 200;
export const DASHBOARD_APP_FILES = 50;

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
    message: string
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

export const FILES_TABLES_SQL = [
  `CREATE TABLE IF NOT EXISTS file_usage (company_id TEXT PRIMARY KEY, bytes INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS file_cleanup (prefix TEXT PRIMARY KEY, company_id TEXT NOT NULL, created_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0)`
];

/** Run a query; the tables come with migrations/0019_files.sql, and are
 *  made here if that hasn't run yet. */
async function withTables<T>(db: D1Database, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (!/no such table/i.test(String((e as Error)?.message || e))) throw e;
    for (const q of FILES_TABLES_SQL) await db.prepare(q).run();
    return fn();
  }
}

/** Take `bytes` more of the company's quota; false when it would go over
 *  (or D1 fails: writes stop rather than run unbounded). */
async function reserveBytes(db: D1Database, companyId: string, bytes: number, quota: number): Promise<boolean> {
  try {
    const row = await withTables(db, () =>
      db
        .prepare(
          `INSERT INTO file_usage (company_id, bytes, updated_at) SELECT ?1, ?2, ?4 WHERE ?2 <= ?3
           ON CONFLICT(company_id) DO UPDATE SET bytes = bytes + ?2, updated_at = ?4 WHERE bytes + ?2 <= ?3
           RETURNING bytes`
        )
        .bind(companyId, bytes, quota, new Date().toISOString())
        .first()
    );
    return !!row;
  } catch (e) {
    console.error("files: quota reserve failed", String(e).slice(0, 200));
    return false;
  }
}

async function releaseBytes(db: D1Database, companyId: string, bytes: number): Promise<void> {
  if (!(bytes > 0)) return;
  try {
    await withTables(db, () =>
      db.prepare("UPDATE file_usage SET bytes = MAX(0, bytes - ?2), updated_at = ?3 WHERE company_id = ?1").bind(companyId, bytes, new Date().toISOString()).run()
    );
  } catch (e) {
    console.error("files: quota release failed", String(e).slice(0, 200));
  }
}

export async function usedBytes(db: D1Database, companyId: string): Promise<number> {
  try {
    const row = await withTables(db, () => db.prepare("SELECT bytes FROM file_usage WHERE company_id = ?").bind(companyId).first<{ bytes: number }>());
    return Number(row?.bytes) || 0;
  } catch {
    return 0;
  }
}

// ---------- Bodies ----------

/** A stream that errors when it carries more or fewer bytes than declared. */
function exactly(stream: ReadableStream, size: number): ReadableStream {
  let seen = 0;
  const counted = stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctl) {
        seen += chunk.byteLength;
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
function toBody(body: unknown, size: unknown): Body {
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
    return { value: exactly(body as ReadableStream, n), size: n };
  }
  if (body && typeof (body as Blob).stream === "function" && typeof (body as Blob).size === "number") {
    const blob = body as Blob;
    if (blob.size > MAX_FILE_BYTES) throw new FilesError(413, `A file can be at most ${MAX_FILE_BYTES / MB} MB.`);
    return { value: exactly(blob.stream(), blob.size), size: blob.size };
  }
  throw new FilesError(400, "put() takes text, an ArrayBuffer or Uint8Array, or a ReadableStream with { size }.");
}

// ---------- One folder of one company ----------

export interface FileInfo {
  path: string;
  size: number;
  contentType: string;
  uploaded: Date;
}
export interface FileBody extends FileInfo {
  body: ReadableStream;
}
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
}

/** The files of one company in one scope (its company files, or one app
 *  environment). Every key it touches starts with its prefix: a path is
 *  checked before it is joined, so nothing can reach another folder. */
export class ScopedFiles {
  readonly prefix: string;
  constructor(private o: ScopedFilesOptions) {
    this.prefix = scopePrefix(o.companyId, o.scope);
  }

  private key(path: unknown): string {
    const bad = filePathError(path) || (this.o.scope.kind === "company" ? companyPathError(String(path)) : null);
    if (bad) throw new FilesError(400, bad);
    return this.prefix + path;
  }

  private async op(kind: "read" | "write") {
    const limit = FILE_DAILY_OPS[this.o.tier][kind];
    if (!(await reserveDailyLimit(this.o.db, `files_${kind}:${this.o.companyId}`, limit))) {
      throw new FilesError(429, `The daily limit of ${limit} file ${kind === "read" ? "reads" : "writes"} is reached. Try again tomorrow.`);
    }
  }

  private info(o: R2Object): FileInfo {
    return {
      path: o.key.slice(this.prefix.length),
      size: o.size,
      contentType: o.httpMetadata?.contentType || guessContentType(o.key),
      uploaded: o.uploaded
    };
  }

  async head(path: string): Promise<FileInfo | null> {
    const key = this.key(path);
    await this.op("read");
    const o = await this.o.bucket.head(key);
    return o ? this.info(o) : null;
  }

  async get(path: string, options: { range?: { offset?: number; length?: number; suffix?: number } } = {}): Promise<(FileBody & { range?: unknown }) | null> {
    const key = this.key(path);
    const range = options?.range;
    if (range !== undefined) {
      const nums = Object.entries(range || {});
      if (!range || typeof range !== "object" || !nums.length || nums.some(([k, v]) => !["offset", "length", "suffix"].includes(k) || !Number.isInteger(v) || (v as number) < 0)) {
        throw new FilesError(400, "range is { offset, length } or { suffix } with whole numbers.");
      }
    }
    await this.op("read");
    const o = await this.o.bucket.get(key, range ? { range: range as R2Range } : undefined);
    if (!o) return null;
    return { ...this.info(o), body: (o as R2ObjectBody).body, ...(range ? { range: (o as any).range } : {}) };
  }

  async list(options: { prefix?: string; cursor?: string; limit?: number; folders?: boolean } = {}): Promise<FileList> {
    const sub = options?.prefix ?? "";
    const bad = folderError(sub);
    if (bad) throw new FilesError(400, bad);
    const limit = Math.min(Math.max(1, Math.floor(Number(options?.limit) || MAX_LIST)), MAX_LIST);
    await this.op("read");
    const r = await this.o.bucket.list({
      prefix: this.prefix + sub,
      limit,
      ...(options?.cursor ? { cursor: String(options.cursor) } : {}),
      ...(options?.folders ? { delimiter: "/" } : {}),
      include: ["httpMetadata"]
    } as R2ListOptions);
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
    const b = toBody(body, options?.size);
    if (b.size > MAX_FILE_BYTES) throw new FilesError(413, `A file can be at most ${MAX_FILE_BYTES / MB} MB.`);
    await this.op("write");
    const old = await this.o.bucket.head(key);
    const delta = b.size - (old?.size || 0);
    const quota = FILE_QUOTA_BYTES[this.o.tier];
    if (delta > 0 && !(await reserveBytes(this.o.db, this.o.companyId, delta, quota))) {
      if (b.value instanceof ReadableStream) b.value.cancel().catch(() => {});
      throw new FilesError(507, `The files of this company would be over ${sizeLabel(quota)}: delete files first.`);
    }
    let stored: R2Object;
    try {
      stored = await this.o.bucket.put(key, b.value as any, { httpMetadata: { contentType } });
    } catch (e) {
      if (delta > 0) await releaseBytes(this.o.db, this.o.companyId, delta);
      if (e instanceof FilesError) throw e;
      throw new FilesError(500, `The file couldn't be stored: ${String((e as Error)?.message || e).slice(0, 200)}`);
    }
    if (delta < 0) await releaseBytes(this.o.db, this.o.companyId, -delta);
    return this.info(stored);
  }

  async delete(path: string): Promise<boolean> {
    const key = this.key(path);
    await this.op("write");
    const old = await this.o.bucket.head(key);
    if (!old) return false;
    await this.o.bucket.delete(key);
    await releaseBytes(this.o.db, this.o.companyId, old.size);
    return true;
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
    segs = rest.split("/").slice(1).map((s) => decodeURIComponent(s));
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

/** A file's address under a base (each part %-encoded). */
export function filesHref(base: string, path: string): string {
  return base + path.split("/").map(encodeURIComponent).join("/");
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
  /** Only existing apps have files (a deleted app's folder is cleaned up) */
  hasApp?: (name: string) => boolean;
  /** Company files changed (the dashboard refreshes) */
  onChange?: () => void;
}

function scoped(env: FilesBindings, caller: { companyId: string; tier: FilesTier }, scope: FileScope): ScopedFiles {
  if (!env.FILES) throw new FilesError(503, "Files aren't available right now.");
  return new ScopedFiles({ bucket: env.FILES, db: env.DB, companyId: caller.companyId, tier: caller.tier, scope });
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

function download(f: FileBody, opts: { head?: boolean; attachment?: boolean }): Response {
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
    headers.set("Content-Disposition", `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    // Never runs as a page, whatever its type
    headers.set("Content-Security-Policy", "sandbox; default-src 'none'");
  }
  if (opts.head) {
    f.body.cancel().catch(() => {});
    return new Response(null, { headers });
  }
  return new Response(f.body, { headers });
}

/**
 * The files API for the AI's bash (curl), answered in-process for its
 * company (bash-routes.ts):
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
  if (appMissing(t.scope)) return json(404, { error: `No app named "${(t.scope as { app: string }).app}".` });
  const method = request.method.toUpperCase();
  try {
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
      const f = await files.get(t.path);
      if (!f) return json(404, { error: `No file ${t.path}.` });
      return download(f, { head: method === "HEAD" });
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

/** From the public internet: refused (the API is for the AI's bash). */
export function publicFilesResponse(): Response {
  return json(401, { error: "The OpenPolsia files API is only for the AI. Apps use env.FILES; founders use their dashboard." });
}

// ---------- Dashboard (the founder) ----------

/** A write that another site started (as isCrossSiteWrite in worker.ts). */
function crossSiteWrite(request: Request, url: URL): boolean {
  if (request.method === "GET" || request.method === "HEAD") return false;
  const site = request.headers.get("sec-fetch-site");
  if (site) return site !== "same-origin";
  const origin = request.headers.get("origin");
  return !!origin && origin !== url.origin;
}

/**
 * /api/company/:id/files/... for the signed-in owner:
 *   GET    .../files                     company files as JSON
 *   GET    .../files/<path>              download (attachment)
 *   GET    .../files/apps/<app>/<env>/<path>   download an app's file
 *   PUT    .../files/<path>              upload (company files; Content-Length needed, streamed)
 *   DELETE .../files/<path>              delete (company files)
 * Returns null for other paths.
 */
export async function handleOwnerFilesRoute(
  env: FilesBindings,
  request: Request,
  url: URL,
  getSession: () => Promise<{ user: { id: string } } | null>
): Promise<Response | null> {
  const m = url.pathname.match(/^\/api\/company\/([^/]+)\/files(\/.*)?$/);
  if (!m) return null;
  if (crossSiteWrite(request, url)) return json(403, { error: "Cross-site request blocked" });
  const session = await getSession();
  if (!session) return json(401, { error: "Unauthorized" });
  const company = await env.DB.prepare(`SELECT id FROM "company" WHERE id = ? AND user_id = ?`).bind(m[1], session.user.id).first<{ id: string }>();
  if (!company) return json(404, { error: "Not found" });
  const billing = await env.DB.prepare(`SELECT subscription_status FROM user_billing WHERE user_id = ?`)
    .bind(session.user.id)
    .first<{ subscription_status: string }>()
    .catch(() => null);
  const caller = { companyId: company.id, tier: (billing?.subscription_status === "active" ? "paid" : "free") as FilesTier };
  const t = parseFilesTarget(m[2] || "/");
  if ("error" in t) return json(400, { error: t.error });
  const method = request.method.toUpperCase();
  try {
    const files = scoped(env, caller, t.scope);
    if (method === "GET" || method === "HEAD") {
      if (t.folder) {
        const out = await files.list({ prefix: t.path, cursor: url.searchParams.get("cursor") || undefined });
        return json(200, { files: out.files.map(infoJson), truncated: out.truncated, ...(out.cursor ? { cursor: out.cursor } : {}), usedBytes: await usedBytes(env.DB, caller.companyId), quotaBytes: FILE_QUOTA_BYTES[caller.tier] });
      }
      const f = await files.get(t.path);
      if (!f) return json(404, { error: "This file doesn't exist (anymore)." });
      return download(f, { head: method === "HEAD", attachment: true });
    }
    if (t.scope.kind !== "company" || t.folder) return json(405, { error: "Only company files can be uploaded or deleted here." });
    if (method === "PUT") {
      const size = Number(request.headers.get("content-length"));
      if (!request.headers.get("content-length") || !Number.isInteger(size) || size < 0) return json(411, { error: "The upload needs a Content-Length." });
      if (size > MAX_FILE_BYTES) return json(413, { error: `A file can be at most ${MAX_FILE_BYTES / MB} MB.` });
      if (!request.body) return json(400, { error: "No file in the request." });
      const saved = await files.put(t.path, request.body, { size, contentType: contentTypeFor(t.path, request.headers.get("content-type"), false) });
      return json(200, { saved: infoJson(saved) });
    }
    if (method === "DELETE") {
      const deleted = await files.delete(t.path);
      return deleted ? json(200, { deleted: t.path }) : json(404, { error: "This file doesn't exist (anymore)." });
    }
    return json(405, { error: "Method not allowed" });
  } catch (e) {
    return errorResponse(e);
  }
}

// ---------- What the dashboard shows ----------

export interface FileRow {
  path: string;
  size: number;
  uploaded: string;
}
export interface FilesSummary {
  company: FileRow[];
  companyTruncated: boolean;
  usedBytes: number;
  quotaBytes: number;
  maxFileBytes: number;
  /** Live (production) files of each live app that has some */
  apps: { app: string; files: FileRow[]; truncated: boolean }[];
}

/** For the dashboard's Files section: direct R2 lists (no daily cap: the
 *  founder's own view), or null when files aren't available. */
export async function filesSummary(env: FilesBindings, companyId: string, tier: FilesTier, liveApps: string[]): Promise<FilesSummary | null> {
  if (!env.FILES || !validCompanyId(companyId)) return null;
  const bucket = env.FILES;
  const rows = async (prefix: string, limit: number) => {
    const r = await bucket.list({ prefix, limit });
    return {
      files: r.objects.map((o) => ({ path: o.key.slice(prefix.length), size: o.size, uploaded: new Date(o.uploaded).toISOString() })),
      truncated: r.truncated
    };
  };
  try {
    const [company, used, apps] = await Promise.all([
      rows(scopePrefix(companyId, { kind: "company" }), DASHBOARD_COMPANY_FILES),
      usedBytes(env.DB, companyId),
      Promise.all(
        liveApps.filter(validAppSegment).map(async (app) => ({ app, ...(await rows(scopePrefix(companyId, { kind: "app", app, env: "production" }), DASHBOARD_APP_FILES)) }))
      )
    ]);
    return {
      company: company.files,
      companyTruncated: company.truncated,
      usedBytes: used,
      quotaBytes: FILE_QUOTA_BYTES[tier],
      maxFileBytes: MAX_FILE_BYTES,
      apps: apps.filter((a) => a.files.length)
    };
  } catch (e) {
    console.error("files: summary failed", String(e).slice(0, 200));
    return null;
  }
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

/** Delete everything under a prefix, in batches of 1000 (list, delete, list
 *  again from the start: safe to repeat after an interruption). The bytes
 *  are released from the company's usage as they go. */
export async function deleteFilesUnder(env: FilesBindings, prefix: string, opts: { maxBatches?: number } = {}): Promise<{ deleted: number; done: boolean }> {
  if (!CLEANUP_PREFIX.test(prefix)) throw new Error(`files cleanup: refusing prefix ${JSON.stringify(prefix)}`);
  if (!env.FILES) return { deleted: 0, done: false };
  const companyId = prefix.slice(0, prefix.indexOf("/"));
  let deleted = 0;
  for (let i = 0; i < (opts.maxBatches ?? 50); i++) {
    const r = await env.FILES.list({ prefix, limit: MAX_LIST });
    if (!r.objects.length) return { deleted, done: true };
    await env.FILES.delete(r.objects.map((o) => o.key));
    deleted += r.objects.length;
    await releaseBytes(env.DB, companyId, r.objects.reduce((n, o) => n + o.size, 0));
    if (!r.truncated) return { deleted, done: true };
  }
  return { deleted, done: false };
}

/** Remember a prefix to delete (before anything is deleted), so the cron
 *  finishes it if this request doesn't. */
export async function queueFilesCleanup(db: D1Database, prefix: string): Promise<void> {
  if (!CLEANUP_PREFIX.test(prefix)) throw new Error(`files cleanup: refusing prefix ${JSON.stringify(prefix)}`);
  await withTables(db, () =>
    db.prepare("INSERT OR IGNORE INTO file_cleanup (prefix, company_id, created_at) VALUES (?, ?, ?)").bind(prefix, prefix.slice(0, prefix.indexOf("/")), new Date().toISOString()).run()
  );
}

/** Delete a queued prefix now; done: the queue entry goes (and for a whole
 *  company its usage row). */
export async function runFilesCleanup(env: FilesBindings, prefix: string, opts: { maxBatches?: number } = {}): Promise<{ deleted: number; done: boolean }> {
  const out = await deleteFilesUnder(env, prefix, opts);
  const companyId = prefix.slice(0, prefix.indexOf("/"));
  if (out.done) {
    await env.DB.prepare("DELETE FROM file_cleanup WHERE prefix = ?").bind(prefix).run().catch(() => {});
    if (prefix === `${companyId}/`) await env.DB.prepare("DELETE FROM file_usage WHERE company_id = ?").bind(companyId).run().catch(() => {});
  } else {
    await env.DB.prepare("UPDATE file_cleanup SET attempts = attempts + 1 WHERE prefix = ?").bind(prefix).run().catch(() => {});
  }
  return out;
}

/** Queue and start: app deleted, company deleted. Never throws. */
export async function cleanupFiles(env: FilesBindings, prefix: string): Promise<void> {
  try {
    await queueFilesCleanup(env.DB, prefix);
    const out = await runFilesCleanup(env, prefix);
    console.log(JSON.stringify({ files_cleanup: prefix.split("/").length > 2 ? "app" : "company", deleted: out.deleted, done: out.done }));
  } catch (e) {
    console.error("files cleanup failed", String(e).slice(0, 200));
  }
}

/** Cron: finish the cleanups that were interrupted (oldest first). */
export async function sweepFileCleanups(env: FilesBindings, maxPrefixes = 20): Promise<void> {
  if (!env.FILES) return;
  const { results } = await withTables(env.DB, () =>
    env.DB.prepare("SELECT prefix FROM file_cleanup ORDER BY created_at LIMIT ?").bind(maxPrefixes).all<{ prefix: string }>()
  );
  for (const r of results || []) {
    try {
      await runFilesCleanup(env, r.prefix, { maxBatches: 20 });
    } catch (e) {
      console.error("files cleanup sweep failed", String(e).slice(0, 200));
    }
  }
}
