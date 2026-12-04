// The AI's bash (justBash) with the company documents as files, written
// back. Pure (documents through a DocStore), so scripts/bash-test.ts runs
// it in Node.
//
// - Every document is a file under /docs at its title (apps/site/index.html
//   is /docs/apps/site/index.html), loaded only when read. An image document
//   (.png, .jpg, .jpeg, .webp; base64 in the database, see images.ts) is a
//   real image file. Titles that can't be a path, and a document whose title
//   is also a folder of others, are under /docs/_other/.
// - Before each command, documents changed elsewhere (another tool, another
//   run, the founder) are loaded again: every document has a revision that
//   SQLite triggers count up on each write (document_rev, bash-routes.ts),
//   so nothing has to be measured or hashed per command.
// - After each command, the files under /docs that the command wrote are
//   compared with their documents: new and changed ones are saved (text as
//   text, images as base64, exactly as generateImage and the apps store
//   them). A document that changed elsewhere while the command ran is not
//   overwritten (notSaved: "changed meanwhile"). Other binary files are not
//   saved. A deleted or moved file stays a document (reported, and the file
//   comes back in the next command). Files outside /docs are thrown away
//   with the sandbox.
// - Limits: a document holds at most MAX_SAVED_DOC_BYTES (stored), an app
//   folder its file count and size (apps.ts), MAX_SAVED_FILES_PER_COMMAND.
//
// just-bash keeps strings in its pipes; binary data travels as a "binary
// string" (one char per byte). The file system here turns those back into
// bytes (BinaryStrings remembers which strings are binary) and reads binary
// files as such, so `curl -o x.png`, `cat a.png > b.png` and `curl -T x.png`
// keep every byte.
//
// curl: just-bash's curl (2.14.0) keeps only the last -d/--data/
// --data-raw/--data-binary and has no -G, while real curl joins every data
// part with "&" (and -G puts them in the query). Stripe's docs (and most
// API docs) use many -d, so curl runs behind normalizeCurlArgs. (Worth
// reporting upstream to just-bash.)

import { Bash, InMemoryFs } from "just-bash";
import { BinaryStrings, ResponseOrigins, bytesToLatin1, latin1ToBytes } from "./net-guard";

export const DOCS_ROOT = "/docs";
/** Stored size of one document (the Durable Object's SQLite holds at most
 *  2 MB per value); an image counts as its base64 text. */
export const MAX_SAVED_DOC_BYTES = 1_900_000;
export const MAX_SAVED_FILES_PER_COMMAND = 50;

// ---------- curl, as real curl reads data options ----------

/** curl options that take the next argument as their value (real curl's,
 *  so a value is never taken for the URL, whether just-bash knows the
 *  option or not). */
const CURL_VALUE_OPTS = new Set([
  "-X", "--request", "-H", "--header", "-F", "--form", "--form-string", "-u", "--user", "-A", "--user-agent", "-e", "--referer",
  "-b", "--cookie", "-c", "--cookie-jar", "-T", "--upload-file", "-m", "--max-time", "--connect-timeout",
  "-o", "--output", "--max-redirs", "-w", "--write-out", "--json", "-K", "--config", "--retry", "--retry-delay", "--retry-max-time",
  "-x", "--proxy", "-U", "--proxy-user", "--proxy-header", "--noproxy", "--connect-to", "--resolve", "-E", "--cert", "--cert-type",
  "--cacert", "--capath", "--key", "--key-type", "--ciphers", "--pinnedpubkey", "--tls-max", "--limit-rate", "-Y", "--speed-limit",
  "-y", "--speed-time", "-z", "--time-cond", "-r", "--range", "-C", "--continue-at", "-D", "--dump-header", "--interface",
  "--local-port", "--max-filesize", "--oauth2-bearer", "--proto", "--proto-redir", "--stderr", "--trace", "--trace-ascii",
  "--unix-socket", "--abstract-unix-socket", "-Q", "--quote", "--dns-servers", "--aws-sigv4", "--variable", "--expect100-timeout",
  "--happy-eyeballs-timeout-ms", "--etag-save", "--etag-compare", "--hsts", "--alt-svc", "--mail-from", "--mail-rcpt",
  "-P", "--ftp-port", "-t", "--telnet-option", "--keepalive-time", "--sasl-authzid", "--service-name", "--socks5", "--socks5-hostname",
  "--doh-url", "--ech", "--ipfs-gateway", "--url-query"
]);
/** Short options that carry their value attached (-XPOST, -uuser:pass). */
const CURL_ATTACHED = /^-[XuAebHFcTmowxKUEYyzrCDQPt]./;
const CURL_DATA_OPTS: Record<string, "raw" | "binary" | "urlencode"> = {
  "-d": "raw",
  "--data": "raw",
  "--data-raw": "raw",
  "--data-ascii": "raw",
  "--data-binary": "binary",
  "--data-urlencode": "urlencode"
};

/** --data-urlencode's forms: "content", "=content", "name=content". */
function curlUrlencode(v: string): string {
  const i = v.indexOf("=");
  if (i < 0) return encodeURIComponent(v);
  return (i > 0 ? v.slice(0, i) + "=" : "") + encodeURIComponent(v.slice(i + 1));
}

/** curl's arguments with every data part joined by "&" into one
 *  --data-raw (or --data-binary), in order, and with -G/--get the data
 *  appended to the URL's query instead (a GET). Arguments are returned as
 *  they are when there is nothing to join, or a part reads a file (@file),
 *  which just-bash handles itself. */
export function normalizeCurlArgs(args: string[]): string[] {
  const out: string[] = [];
  const data: { kind: "raw" | "binary" | "urlencode"; value: string }[] = [];
  const urls: number[] = [];
  let get = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      out.push(a);
      for (const rest of args.slice(i + 1)) {
        urls.push(out.length);
        out.push(rest);
      }
      break;
    }
    if (a === "-G" || a === "--get") {
      get = true;
      continue;
    }
    if (CURL_DATA_OPTS[a]) {
      data.push({ kind: CURL_DATA_OPTS[a], value: args[++i] ?? "" });
      continue;
    }
    const eq = a.indexOf("=");
    if (a.startsWith("--") && eq > 0 && CURL_DATA_OPTS[a.slice(0, eq)]) {
      data.push({ kind: CURL_DATA_OPTS[a.slice(0, eq)], value: a.slice(eq + 1) });
      continue;
    }
    if (/^-d./.test(a)) {
      data.push({ kind: "raw", value: a.slice(2) });
      continue;
    }
    if (CURL_VALUE_OPTS.has(a)) {
      out.push(a);
      if (i + 1 < args.length) out.push(args[++i]);
      continue;
    }
    // --url <url>: just-bash reads URLs as plain arguments
    if (a === "--url" && i + 1 < args.length) {
      urls.push(out.length);
      out.push(args[++i]);
      continue;
    }
    if (a.startsWith("--url=")) {
      urls.push(out.length);
      out.push(a.slice(6));
      continue;
    }
    if (CURL_ATTACHED.test(a)) {
      out.push(a);
      continue;
    }
    // Combined flags (-sSG): G taken out
    if (/^-[sSfLIiOvG]+$/.test(a) && a.includes("G")) {
      get = true;
      const rest = a.replace(/G/g, "");
      if (rest !== "-") out.push(rest);
      continue;
    }
    if (!a.startsWith("-") || a === "-") urls.push(out.length);
    out.push(a);
  }
  const readsFile = data.some((d) => (d.kind === "urlencode" ? /^[^=]*@/.test(d.value) : d.value.startsWith("@")));
  if (readsFile) return args;
  // -G alone: just without the flag just-bash doesn't know
  if (!data.length) return get ? out : args;
  if (!get && data.length === 1) return args;
  const joined = data.map((d) => (d.kind === "urlencode" ? curlUrlencode(d.value) : d.value)).join("&");
  if (get) {
    for (const i of urls) out[i] += (out[i].includes("?") ? "&" : "?") + joined;
    return out;
  }
  return [...out, data.some((d) => d.kind === "binary") ? "--data-binary" : "--data-raw", joined];
}
const MAX_TITLE = 300;
const OTHER = "_other";

const IMAGE_RE = /\.(jpe?g|png|webp)$/i;
export const isImagePath = (p: string) => IMAGE_RE.test(p);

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

export interface SavedFile {
  path: string;
  title: string;
  id: string;
  bytes: number;
  kind: "text" | "image";
  created: boolean;
  /** The host a curl answer saved as this file came from */
  from?: string;
}
export interface NotSaved {
  path: string;
  reason: string;
}
/** A file removed or moved away whose document still exists. */
export interface KeptDocument {
  path: string;
  title: string;
}

/** The limits of the app folder a title is in, or null. */
export type FolderLimit = (title: string) => { folder: string; maxFiles: number; maxBytes: number } | null;

// ---------- Bytes ----------

const utf8 = new TextEncoder();
const utf8Bytes = (s: string) => utf8.encode(s).byteLength;

function fromBase64(b64: string): Uint8Array {
  try {
    return latin1ToBytes(atob(b64.replace(/\s/g, "")));
  } catch {
    return new Uint8Array(0);
  }
}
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
  const ext = (path.match(IMAGE_RE)?.[1] || "").toLowerCase();
  const png = b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a;
  const jpeg = b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  const webp = b.length > 12 && String.fromCharCode(...b.subarray(0, 4)) === "RIFF" && String.fromCharCode(...b.subarray(8, 12)) === "WEBP";
  const ok = ext === "png" ? png : ext === "webp" ? webp : jpeg;
  if (ok) return null;
  const actual = png ? "a PNG" : jpeg ? "a JPEG" : webp ? "a WebP" : null;
  if (actual) return `this is ${actual} image, not .${ext}: give the file the right extension`;
  const text = strictUtf8(b.subarray(0, 300)) !== null;
  return `not a valid .${ext} image${text ? " (it is text, probably an error message from the server: run the curl command without -o, or cat the file, to read it)" : ""}`;
}

// ---------- Titles and paths ----------

function cleanSegment(s: string): string {
  return s.replace(/[^A-Za-z0-9._ -]+/g, "_").replace(/^\.+/, "_").slice(0, 120) || "_";
}

/** A document title as a path under /docs, or null when it can't be one. */
export function titlePath(title: string): string | null {
  if (!title || title.length > MAX_TITLE || title.startsWith("/") || title.endsWith("/")) return null;
  if (/[\u0000-\u001f\u007f\\]/.test(title)) return null;
  const segs = title.split("/");
  if (segs.some((s) => !s || s === "." || s === ".." || s.trim() !== s)) return null;
  if (segs[0] === OTHER) return null;
  return `${DOCS_ROOT}/${title}`;
}

function fallbackPath(d: DocMeta): string {
  return `${DOCS_ROOT}/${OTHER}/${cleanSegment(d.title.replace(/\//g, "_"))}.${d.id.slice(0, 8)}`;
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

// ---------- The file system ----------

type Enc = { encoding?: string | null } | string | undefined;
const explicitEncoding = (o: Enc) => (typeof o === "string" ? o : o && typeof o === "object" ? o.encoding : undefined);

/** InMemoryFs that remembers which paths a command wrote and keeps binary
 *  data as bytes. */
class SandboxFs extends InMemoryFs {
  dirty = new Set<string>();
  /** path -> host, for files written with a curl answer */
  origin = new Map<string, string>();
  tracking = false;
  constructor(
    private bin: BinaryStrings,
    private origins?: ResponseOrigins
  ) {
    super();
  }
  private abs(p: string) {
    return this.resolvePath("/", String(p));
  }
  private mark(p: string) {
    if (this.tracking) this.dirty.add(this.abs(p));
  }
  /** A string written to an image file, or a string known to be binary, is
   *  bytes. Shell redirections pass "utf8" for any command output (and
   *  "binary" when they know it is), so only other encodings are kept. */
  private asBytes(path: string, content: any, options: Enc): any {
    const encoding = String(explicitEncoding(options) || "utf8").toLowerCase();
    if (typeof content !== "string" || (encoding !== "utf8" && encoding !== "utf-8")) return content;
    if (this.bin.has(content)) return latin1ToBytes(content);
    if (isImagePath(path) && /[\x80-\xff]/.test(content) && !/[^\x00-\xff]/.test(content)) return latin1ToBytes(content);
    return content;
  }
  private noteOrigin(path: string, content: any) {
    if (!this.tracking) return;
    const host = typeof content === "string" ? this.origins?.get(content) : undefined;
    if (host) this.origin.set(this.abs(path), host);
    else this.origin.delete(this.abs(path));
  }
  override async writeFile(path: string, content: any, options?: any): Promise<void> {
    this.mark(path);
    this.noteOrigin(path, content);
    return super.writeFile(path, this.asBytes(path, content, options), options);
  }
  override async appendFile(path: string, content: any, options?: any): Promise<void> {
    this.mark(path);
    const add = this.asBytes(path, content, options);
    if (add instanceof Uint8Array && (await this.exists(path))) {
      const before = await super.readFileBuffer(path);
      const all = new Uint8Array(before.byteLength + add.byteLength);
      all.set(before, 0);
      all.set(add, before.byteLength);
      return super.writeFile(path, all);
    }
    return super.appendFile(path, add, options);
  }
  /** Binary files (images, or anything that isn't UTF-8) are read as a
   *  binary string, so they travel through pipes and curl -T unchanged. */
  override async readFile(path: string, options?: any): Promise<string> {
    if (explicitEncoding(options)) return super.readFile(path, options);
    const b = await super.readFileBuffer(path);
    const text = isImagePath(path) ? null : strictUtf8(b);
    if (text !== null) return text;
    const s = bytesToLatin1(b);
    this.bin.add(s);
    return s;
  }
  override async rm(path: string, options?: any) {
    this.mark(path);
    return super.rm(path, options);
  }
  override async cp(src: string, dest: string, options?: any) {
    this.mark(dest);
    return super.cp(src, dest, options);
  }
  override async mv(src: string, dest: string) {
    this.mark(src);
    this.mark(dest);
    const from = this.origin.get(this.abs(src));
    if (from && this.tracking) this.origin.set(this.abs(dest), from);
    return super.mv(src, dest);
  }
  override async symlink(target: string, path: string) {
    this.mark(path);
    return super.symlink(target, path);
  }
  override async link(existing: string, path: string) {
    this.mark(path);
    return super.link(existing, path);
  }
  /** Was this path (or a folder above it) written in this command? */
  wasWritten(p: string): boolean {
    for (let q = p; q && q !== "/"; q = q.slice(0, q.lastIndexOf("/")) || "/") if (this.dirty.has(q)) return true;
    return false;
  }
}

// ---------- The sandbox ----------

export interface SandboxOptions {
  store: DocStore;
  /** curl's fetch (net-guard.ts); without it bash has no network */
  fetch?: (url: string, options?: any) => Promise<any>;
  /** Called at the start of every command (net-guard's beginCommand) */
  beginCommand?: () => void;
  /** Masks secret values in what the AI sees */
  mask?: (text: string) => string;
  /** Requests curl made in the command that just ran */
  requestCount?: () => number;
  /** Answers with a body curl got in the command that just ran */
  responseCount?: () => number;
  env?: Record<string, string>;
  /** Variables set again before every command (secret placeholders: a key
   *  added during the run is there from the next command) */
  commandEnv?: () => Record<string, string>;
  binary?: BinaryStrings;
  origins?: ResponseOrigins;
  folderLimit?: FolderLimit;
  /** Called after documents were written */
  onSaved?: (files: SavedFile[]) => void;
  /** Per command (cooperative: stops at the next statement) */
  timeoutMs?: number;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  saved: SavedFile[];
  notSaved: NotSaved[];
  /** Removed or moved files whose documents still exist */
  kept: KeptDocument[];
  /** Requests curl made */
  requests: number;
  /** Answers with a body (their text is untrusted) */
  responses: number;
  /** Hosts of downloaded (untrusted) documents the command read */
  untrustedRead: string[];
}

interface Mounted {
  id: string;
  title: string;
  rev: number;
}

export class DocsSandbox {
  private fs: SandboxFs;
  private bash: Bash;
  private bin: BinaryStrings;
  /** path -> the document mounted there */
  private mounted = new Map<string, Mounted>();
  private stale = new Set<string>();
  /** Downloaded documents read in the current command (by host) */
  private untrustedRead = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private o: SandboxOptions) {
    this.bin = o.binary || new BinaryStrings();
    this.fs = new SandboxFs(this.bin, o.origins);
    this.bash = new Bash({
      fs: this.fs,
      ...(o.fetch ? { fetch: o.fetch as any } : {}),
      env: o.env || {},
      executionLimits: { maxStringLength: 40 * 1024 * 1024, maxOutputSize: 40 * 1024 * 1024 }
    });
    // curl reads data options as real curl does (normalizeCurlArgs)
    const builtinCurl = (this.bash as any).commands?.get?.("curl");
    if (builtinCurl?.execute) {
      this.bash.registerCommand({ name: "curl", execute: (args: string[], ctx: any) => builtinCurl.execute(normalizeCurlArgs(args), ctx) } as any);
    }
  }

  /** A document changed through another tool: load it again before the next command. */
  invalidate(title: string) {
    this.stale.add(title);
  }

  /** Bring /docs up to date with the documents (no tracking). */
  private async refresh() {
    const docs = this.o.store.list();
    // Newest per title; then the paths (a title that is also a folder of
    // other titles, or isn't a path, goes to _other/)
    const newest = new Map<string, DocMeta>();
    for (const d of docs) if (!newest.has(d.title)) newest.set(d.title, d);
    const wanted = new Map<string, DocMeta>();
    const folders = new Set<string>();
    for (const t of newest.keys()) {
      const p = titlePath(t);
      if (!p) continue;
      for (let i = p.indexOf("/", DOCS_ROOT.length + 1); i > 0; i = p.indexOf("/", i + 1)) folders.add(p.slice(0, i));
    }
    for (const d of newest.values()) {
      const p = titlePath(d.title);
      wanted.set(p && !folders.has(p) ? p : fallbackPath(d), d);
    }
    for (const [path, m] of this.mounted) {
      if (wanted.get(path)?.id === m.id) continue;
      // The document is gone (or another one has this path now)
      this.mounted.delete(path);
      if (!wanted.has(path)) await this.fs.rm(path, { force: true }).catch(() => {});
    }
    for (const [path, d] of wanted) {
      const m = this.mounted.get(path);
      // Unchanged, still there: keep (a removed file of a kept document comes back)
      if (m && m.id === d.id && m.rev === d.rev && !this.stale.has(d.title) && (await this.fs.exists(path))) continue;
      const id = d.id;
      const image = isImagePath(d.title);
      this.fs.writeFileLazy(path, () => {
        const c = this.o.store.content(id) ?? "";
        // A document downloaded earlier: what the command prints from it is untrusted
        if (this.fs.tracking) {
          const from = this.o.store.source?.(id);
          if (from) this.untrustedRead.add(from);
        }
        return image ? fromBase64(c) : c;
      });
      this.mounted.set(path, { id: d.id, title: d.title, rev: d.rev });
    }
    this.stale.clear();
    if (!(await this.fs.exists(DOCS_ROOT))) await this.fs.mkdir(DOCS_ROOT, { recursive: true });
  }

  /** Run one command (one at a time), then save what it wrote under /docs. */
  exec(command: string): Promise<CommandResult> {
    const run = this.queue.then(() => this.execNow(command));
    this.queue = run.catch(() => {});
    return run;
  }

  private async execNow(command: string): Promise<CommandResult> {
    this.fs.tracking = false;
    await this.refresh();
    this.fs.dirty.clear();
    this.fs.origin.clear();
    this.untrustedRead.clear();
    this.o.beginCommand?.();
    this.fs.tracking = true;
    let r: { stdout: string; stderr: string; exitCode: number };
    try {
      const env = this.o.commandEnv?.();
      r = await this.bash.exec(command, { signal: AbortSignal.timeout(this.o.timeoutMs ?? 120_000), ...(env ? { env } : {}) });
    } catch (e) {
      r = { stdout: "", stderr: String((e as Error)?.message || e), exitCode: 1 };
    } finally {
      this.fs.tracking = false;
    }
    const requests = this.o.requestCount?.() ?? 0;
    const responses = this.o.responseCount?.() ?? 0;
    const { saved, notSaved, kept } = await this.save();
    if (saved.length) this.o.onSaved?.(saved);
    const mask = this.o.mask || ((s: string) => s);
    return { stdout: mask(r.stdout), stderr: mask(r.stderr), exitCode: r.exitCode, saved, notSaved, kept, requests, responses, untrustedRead: [...this.untrustedRead] };
  }

  /** Is this output binary data rather than text? */
  isBinaryOutput(s: string): boolean {
    return this.bin.has(s) || /\u0000/.test(s);
  }

  private async save(): Promise<{ saved: SavedFile[]; notSaved: NotSaved[]; kept: KeptDocument[] }> {
    const saved: SavedFile[] = [];
    const notSaved: NotSaved[] = [];
    const kept: KeptDocument[] = [];
    if (!this.fs.dirty.size) return { saved, notSaved, kept };
    // Documents whose file the command removed or moved away: they stay
    for (const [path, m] of this.mounted) {
      if (this.fs.wasWritten(path) && !(await this.fs.exists(path))) kept.push({ path, title: m.title });
    }
    const paths = this.fs
      .getAllPaths()
      .filter((p) => p.startsWith(DOCS_ROOT + "/") && this.fs.wasWritten(p))
      .sort();
    // App folders: what they hold now, kept up to date while saving
    const folderStats = new Map<string, Map<string, number>>();
    const statsFor = (folder: string) => {
      let s = folderStats.get(folder);
      if (!s) {
        s = this.o.store.folderSizes(folder);
        folderStats.set(folder, s);
      }
      return s;
    };

    for (const path of paths) {
      let st;
      try {
        st = await this.fs.lstat(path);
      } catch {
        continue;
      }
      if (!st.isFile) {
        if (st.isSymbolicLink) notSaved.push({ path, reason: "links aren't saved; copy the file instead (cp)" });
        continue;
      }
      if (saved.length >= MAX_SAVED_FILES_PER_COMMAND) {
        notSaved.push({ path, reason: `at most ${MAX_SAVED_FILES_PER_COMMAND} files are saved per command; run the rest in another command` });
        continue;
      }
      const m = this.mounted.get(path);
      const title = m ? m.title : path.slice(DOCS_ROOT.length + 1);
      if (!m) {
        const bad = newTitleError(title);
        if (bad) {
          notSaved.push({ path, reason: bad });
          continue;
        }
      }
      const bytes = await this.fs.readFileBuffer(path);
      const image = isImagePath(title);
      let content: string;
      if (image) {
        const bad = imageKindError(title, bytes);
        if (bad) {
          notSaved.push({ path, reason: bad });
          continue;
        }
        content = toBase64(bytes);
      } else {
        const text = strictUtf8(bytes);
        if (text === null) {
          notSaved.push({ path, reason: "binary file: only .png, .jpg, .jpeg and .webp images and text files are saved as documents" });
          continue;
        }
        content = text;
      }
      const size = utf8Bytes(content);
      if (size > MAX_SAVED_DOC_BYTES) {
        notSaved.push({
          path,
          reason: `${Math.round(size / 1024)} KB stored is over the ${Math.round(MAX_SAVED_DOC_BYTES / 1024)} KB a document can hold${image ? " (an image is stored as base64, a third larger): make it smaller first, e.g. with the images API (width, quality)" : ""}`
        });
        continue;
      }
      if (m) {
        // Changed elsewhere while this command ran: don't overwrite it
        const rev = this.o.store.rev(m.id);
        if (rev === null) {
          notSaved.push({ path, reason: "the document was deleted meanwhile" });
          continue;
        }
        if (rev !== m.rev) {
          notSaved.push({ path, reason: "the document was changed meanwhile (by another tool, run or the founder), so this change wasn't saved: read it again and redo the change" });
          this.stale.add(m.title);
          continue;
        }
        if (this.o.store.content(m.id) === content) continue;
      }
      const limit = this.o.folderLimit?.(title);
      if (limit) {
        const files = new Map(statsFor(limit.folder));
        files.set(title, size);
        const total = [...files.values()].reduce((n, b) => n + b, 0);
        if (files.size > limit.maxFiles) {
          notSaved.push({ path, reason: `${limit.folder}/ would have ${files.size} files; an app can have at most ${limit.maxFiles}` });
          continue;
        }
        if (total > limit.maxBytes) {
          notSaved.push({ path, reason: `${limit.folder}/ would be ${Math.round(total / 1024)} KB; the limit is ${Math.round(limit.maxBytes / 1024 / 1024)} MB` });
          continue;
        }
        folderStats.set(limit.folder, files);
      }
      let id: string;
      if (m) {
        this.o.store.update(m.id, content);
        id = m.id;
      } else {
        id = this.o.store.create(title, content);
      }
      this.mounted.set(path, { id, title, rev: this.o.store.rev(id) ?? 0 });
      const from = this.fs.origin.get(path);
      saved.push({ path, title, id, bytes: image ? bytes.byteLength : size, kind: image ? "image" : "text", created: !m, ...(from ? { from } : {}) });
    }
    return { saved, notSaved, kept };
  }
}
