// The company's files as a file system for just-bash, in the shell's
// isolate. It keeps track of which listed file each file is, so the
// company's object can make a move a move and a copy a copy:
//
//   was    the listed file this is (it keeps it when it is moved or
//          written; a copy or a new file has none)
//   ref    the listed file whose content it holds, unread or unchanged
//   bytes  its own content, once written
//
// Contents are read when a command reads them, with the files after them in
// the same folder read ahead. No links: the company's files have none.
import type { CpOptions, FileContent, FsStat, IFileSystem, MkdirOptions, RmOptions } from "just-bash/browser";
import type { ShellChange, ShellEntry, ShellReader } from "../../../src/capabilities/shell/shell-types";

type Encoding = "utf8" | "utf-8" | "ascii" | "binary" | "base64" | "hex" | "latin1";
type EncodingOption = Encoding | { encoding?: Encoding | null } | null | undefined;

interface FileNode {
  kind: "file";
  id: number;
  was?: number;
  ref?: number;
  bytes?: Uint8Array;
  mode: number;
  mtime: number;
}
interface DirNode {
  kind: "dir";
  id: number;
  children: Map<string, Node>;
  mode: number;
  mtime: number;
  /** By a mkdir: said in the answer when nothing went in */
  made?: boolean;
}
type Node = FileNode | DirNode;

/** Contents kept in memory; what wasn't written can be read again */
const KEEP_BYTES = 24 * 1024 * 1024;
/** New content one command may hold */
export const MAX_WRITTEN_BYTES = 20 * 1024 * 1024;
const AHEAD_FILES = 256;
const AHEAD_BYTES = 2 * 1024 * 1024;

const err = (code: string, text: string, op: string, path: string) => Object.assign(new Error(`${code}: ${text}, ${op} '${path}'`), { code });
const noEntry = (op: string, path: string) => err("ENOENT", "no such file or directory", op, path);

const encoder = new TextEncoder();
const encodingOf = (o: EncodingOption): Encoding => (typeof o === "string" ? o : (o?.encoding ?? "utf8"));

function toBytes(content: FileContent, encoding: Encoding): Uint8Array {
  if (typeof content !== "string") return content.slice();
  if (encoding === "base64") return Uint8Array.from(atob(content), (c) => c.charCodeAt(0));
  if (encoding === "hex") return Uint8Array.from(content.match(/../g) || [], (h) => parseInt(h, 16));
  if (encoding === "utf8" || encoding === "utf-8") return encoder.encode(content);
  const out = new Uint8Array(content.length);
  for (let i = 0; i < content.length; i++) out[i] = content.charCodeAt(i);
  return out;
}

function latin1(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return s;
}

function fromBytes(b: Uint8Array, encoding: Encoding): string {
  if (encoding === "utf8" || encoding === "utf-8") return new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(b);
  if (encoding === "base64") return btoa(latin1(b));
  if (encoding === "hex") return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return latin1(b);
}

// ---------- Bytes that aren't UTF-8 text ----------

// An older export (Latin-1, as Excel writes) or a binary. just-bash's text
// commands (sed, awk, grep, sort, tr) read such a byte as U+FFFD, or write
// it back as two; cat, head, cut, cp and >> keep it.

interface NotText {
  /** U+FFFD that are in it already */
  lost: number;
  /** Its bytes above 127 */
  high: Set<number>;
  binary: boolean;
}

const utf8Text = (b: Uint8Array): string | null => {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);
  } catch {
    return null;
  }
};
/** How often U+FFFD is in these bytes, as UTF-8 */
function lostIn(b: Uint8Array): number {
  let n = 0;
  for (let i = b.indexOf(0xef); i >= 0; i = b.indexOf(0xef, i + 1)) if (b[i + 1] === 0xbf && b[i + 2] === 0xbd) n++;
  return n;
}
function notText(b: Uint8Array): NotText | null {
  if (utf8Text(b) !== null) return null;
  const high = new Set<number>();
  for (const x of b) if (x > 127) high.add(x);
  return { lost: lostIn(b), high, binary: b.includes(0) };
}
/** Was this made of such a file by a text command? What has no 0 byte isn't
 *  a binary's own content (gunzip). `letters`: also when its letters are
 *  right, but stored as UTF-8 (sort, tr); else only the ones that are lost:
 *  U+FFFD, or Windows' € and quotes as control characters. */
function madeOf(b: Uint8Array, was: NotText, letters: boolean): boolean {
  if (was.binary && !b.includes(0)) return false;
  if (lostIn(b) > was.lost) return true;
  const text = utf8Text(b);
  if (text === null) return false;
  const last = letters || was.binary ? 0xff : 0x9f;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) <= last && was.high.has(text.charCodeAt(i))) return true;
  return false;
}

const same = (a: Uint8Array, b: Uint8Array) => {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
};

/** "/a//b/../c" as ["a", "c"] */
function parts(path: string): string[] {
  if (path.includes("\0")) throw err("ENOENT", "path contains null byte", "open", path.replace(/\0/g, ""));
  const out: string[] = [];
  for (const p of path.split("/")) {
    if (!p || p === ".") continue;
    if (p === "..") out.pop();
    else out.push(p);
  }
  return out;
}

export class CompanyFs implements IFileSystem {
  private root: DirNode;
  private ids = 0;
  /** Contents read (refs), oldest first */
  private cache = new Map<number, Uint8Array>();
  private cached = 0;
  private failed = new Map<number, string>();
  private loading = new Map<number, Promise<void>>();
  private ahead = 1;
  private written = 0;
  /** Set when a limit was passed: nothing of this command is saved */
  stopped: string | null = null;
  readonly used = new Set<number>();
  readonly notRead = new Map<string, string>();
  /** Files read that aren't UTF-8 text */
  private odd = new Map<number, NotText>();

  constructor(
    private entries: ShellEntry[],
    private reader: ShellReader
  ) {
    this.root = this.dir();
    entries.forEach((e, ref) => {
      const segs = e.path.split("/");
      const at = this.folder(segs.slice(0, -1), true, e.path);
      at.children.set(segs[segs.length - 1], { kind: "file", id: this.ids++, was: ref, ref, mode: 0o644, mtime: e.mtime });
      at.mtime = Math.max(at.mtime, e.mtime);
    });
  }

  private dir(): DirNode {
    return { kind: "dir", id: this.ids++, children: new Map(), mode: 0o755, mtime: 0 };
  }

  // ---------- The tree ----------

  private find(path: string): Node | null {
    let at: Node = this.root;
    for (const p of parts(path)) {
      if (at.kind !== "dir") return null;
      const next = at.children.get(p);
      if (!next) return null;
      at = next;
    }
    return at;
  }

  private folder(segs: string[], make: boolean, path: string): DirNode {
    let at = this.root;
    for (const p of segs) {
      let next = at.children.get(p);
      if (!next) {
        if (!make) throw noEntry("open", path);
        next = this.dir();
        next.mtime = this.root.mtime;
        at.children.set(p, next);
      }
      if (next.kind !== "dir") throw err("ENOTDIR", "not a directory", "open", path);
      at = next;
    }
    return at;
  }

  /** The folder a path is in (made when it isn't there) and its name */
  private place(path: string, op: string): { at: DirNode; name: string } {
    const segs = parts(path);
    if (!segs.length) throw err("EISDIR", "illegal operation on a directory", op, path);
    return { at: this.folder(segs.slice(0, -1), true, path), name: segs[segs.length - 1] };
  }

  // ---------- Contents ----------

  private keep(ref: number, bytes: Uint8Array) {
    this.cache.set(ref, bytes);
    const odd = this.odd.has(ref) ? null : notText(bytes);
    if (odd) this.odd.set(ref, odd);
    this.cached += bytes.byteLength;
    for (const [old, b] of this.cache) {
      if (this.cached <= KEEP_BYTES || old === ref) break;
      this.cache.delete(old);
      this.cached -= b.byteLength;
    }
  }

  private async content(ref: number, path: string): Promise<Uint8Array> {
    this.used.add(ref);
    const refused = () => {
      const reason = this.failed.get(ref);
      if (reason === undefined) return;
      this.notRead.set(path.replace(/^\/+/, ""), reason);
      throw err("EIO", reason, "read", path);
    };
    refused();
    const have = this.cache.get(ref);
    if (have) return have;
    if (this.stopped) throw err("EIO", this.stopped, "read", path);
    let wait = this.loading.get(ref);
    if (!wait) {
      const refs = [ref];
      let bytes = this.entries[ref].size;
      // The next files of the list (it is sorted by path): four times more each time
      for (let i = ref + 1; i < this.entries.length && refs.length < this.ahead && bytes < AHEAD_BYTES; i++) {
        if (this.cache.has(i) || this.failed.has(i) || this.loading.has(i)) continue;
        bytes += this.entries[i].size;
        if (bytes < AHEAD_BYTES) refs.push(i);
      }
      this.ahead = Math.min(AHEAD_FILES, this.ahead * 4);
      wait = this.reader(refs).then((got) => {
        for (const r of got) {
          if ("error" in r) {
            this.failed.set(r.ref, r.error);
            if (r.stop) this.stopped ??= r.error;
          } else this.keep(r.ref, r.bytes);
        }
      });
      for (const r of refs) this.loading.set(r, wait);
      try {
        await wait;
      } finally {
        for (const r of refs) this.loading.delete(r);
      }
    } else await wait;
    refused();
    const got = this.cache.get(ref);
    if (got) return got;
    // Read ahead and dropped again, or not answered
    const [alone] = await this.reader([ref]);
    if (!alone || "error" in alone) {
      this.failed.set(ref, alone && "error" in alone ? alone.error : "it couldn't be read");
      refused();
    }
    const bytes = (alone as { bytes: Uint8Array }).bytes;
    this.keep(ref, bytes);
    return bytes;
  }

  private size(n: FileNode): number {
    return n.bytes ? n.bytes.byteLength : (this.cache.get(n.ref!)?.byteLength ?? this.entries[n.ref!].size);
  }

  private set(n: FileNode, bytes: Uint8Array, path: string) {
    const grow = bytes.byteLength - (n.bytes?.byteLength ?? 0);
    if (this.written + grow > MAX_WRITTEN_BYTES) {
      this.stopped ??= `one command can write at most ${MAX_WRITTEN_BYTES / 1024 / 1024} MB`;
      throw err("ENOSPC", this.stopped, "write", path);
    }
    this.written += grow;
    n.mtime = Date.now();
    n.bytes = bytes;
    n.ref = undefined;
  }

  private file(path: string, op: string): FileNode {
    const n = this.find(path);
    if (!n) throw noEntry(op, path);
    if (n.kind === "dir") throw err("EISDIR", "illegal operation on a directory", op, path);
    return n;
  }

  // ---------- IFileSystem ----------

  async readFileBuffer(path: string): Promise<Uint8Array> {
    const n = this.file(path, "read");
    // (a copy: what a command does with it stays its own)
    return n.bytes ? n.bytes.slice() : (await this.content(n.ref!, path)).slice();
  }
  async readFile(path: string, options?: EncodingOption): Promise<string> {
    return fromBytes(await this.readFileBuffer(path), encodingOf(options));
  }
  async readFileBytes(path: string): Promise<any> {
    return latin1(await this.readFileBuffer(path));
  }

  async writeFile(path: string, content: FileContent, options?: EncodingOption): Promise<void> {
    const { at, name } = this.place(path, "open");
    let n = at.children.get(name);
    if (n?.kind === "dir") throw err("EISDIR", "illegal operation on a directory", "open", path);
    const bytes = toBytes(content, encodingOf(options));
    if (!n) {
      n = { kind: "file", id: this.ids++, mode: 0o644, mtime: 0 };
      this.set(n, bytes, path);
      at.children.set(name, n);
      return;
    }
    this.set(n, bytes, path);
    // Written back as it was (sed -i without a match): unchanged
    const before = n.was === undefined ? undefined : this.cache.get(n.was);
    if (before && same(before, bytes)) {
      this.written -= bytes.byteLength;
      n.bytes = undefined;
      n.ref = n.was;
    }
  }

  async appendFile(path: string, content: FileContent, options?: EncodingOption): Promise<void> {
    const n = this.find(path);
    if (!n) return this.writeFile(path, content, options);
    if (n.kind === "dir") throw err("EISDIR", "illegal operation on a directory", "write", path);
    const more = toBytes(content, encodingOf(options));
    // (a redirect opens its file by appending nothing)
    if (!more.byteLength) return;
    const before = n.bytes ?? (await this.content(n.ref!, path));
    const all = new Uint8Array(before.byteLength + more.byteLength);
    all.set(before);
    all.set(more, before.byteLength);
    this.set(n, all, path);
  }

  async exists(path: string): Promise<boolean> {
    return !path.includes("\0") && !!this.find(path);
  }

  async stat(path: string): Promise<FsStat> {
    const n = this.find(path);
    if (!n) throw noEntry("stat", path);
    return {
      isFile: n.kind === "file",
      isDirectory: n.kind === "dir",
      isSymbolicLink: false,
      mode: n.mode,
      size: n.kind === "file" ? this.size(n) : 0,
      mtime: new Date(n.mtime),
      identity: `company:${n.id}`
    };
  }
  lstat(path: string): Promise<FsStat> {
    return this.stat(path);
  }

  async mkdir(path: string, options?: MkdirOptions): Promise<void> {
    const segs = parts(path);
    const n = this.find(path);
    if (n) {
      if (n.kind === "dir" && options?.recursive) return;
      throw err("EEXIST", `${n.kind === "dir" ? "directory" : "file"} already exists`, "mkdir", path);
    }
    const at = this.folder(segs.slice(0, -1), !!options?.recursive, path);
    const made = this.dir();
    made.mtime = Date.now();
    made.made = true;
    at.children.set(segs[segs.length - 1], made);
  }

  async createExclusive(path: string, options: { mode: number; directory?: boolean }): Promise<void> {
    if (this.find(path)) throw err("EEXIST", "file already exists", "open", path);
    const segs = parts(path);
    this.folder(segs.slice(0, -1), false, path);
    if (options.directory) await this.mkdir(path);
    else await this.writeFile(path, "");
    this.find(path)!.mode = options.mode;
  }

  async readdirWithFileTypes(path: string): Promise<{ name: string; isFile: boolean; isDirectory: boolean; isSymbolicLink: boolean }[]> {
    const n = this.find(path);
    if (!n) throw noEntry("scandir", path);
    if (n.kind !== "dir") throw err("ENOTDIR", "not a directory", "scandir", path);
    return [...n.children].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, c]) => ({ name, isFile: c.kind === "file", isDirectory: c.kind === "dir", isSymbolicLink: false }));
  }
  async readdir(path: string): Promise<string[]> {
    return (await this.readdirWithFileTypes(path)).map((e) => e.name);
  }

  async rm(path: string, options?: RmOptions): Promise<void> {
    const n = this.find(path);
    if (!n) {
      if (options?.force) return;
      throw noEntry("rm", path);
    }
    if (n.kind === "dir" && n.children.size && !options?.recursive) throw err("ENOTEMPTY", "directory not empty", "rm", path);
    const { at, name } = this.place(path, "rm");
    at.children.delete(name);
    this.forget(n);
  }

  /** What a removed file wrote no longer counts */
  private forget(n: Node) {
    if (n.kind === "dir") n.children.forEach((c) => this.forget(c));
    else this.written -= n.bytes?.byteLength ?? 0;
  }

  private copy(n: Node, path: string): Node {
    if (n.kind === "dir") {
      const d = this.dir();
      d.mtime = Date.now();
      for (const [name, c] of n.children) d.children.set(name, this.copy(c, path));
      return d;
    }
    const f: FileNode = { kind: "file", id: this.ids++, mode: n.mode, mtime: Date.now() };
    if (n.bytes) this.set(f, n.bytes, path);
    else f.ref = n.ref;
    return f;
  }

  /** Put a file or folder at a path: over a file, or into a folder that is
   *  there (file by file) */
  private put(n: Node, at: DirNode, name: string, path: string, moved: boolean) {
    const there = at.children.get(name);
    if (!there) {
      at.children.set(name, n);
      return;
    }
    if (there.kind !== n.kind) {
      throw there.kind === "dir" ? err("EISDIR", "cannot overwrite directory with non-directory", "rename", path) : err("ENOTDIR", "cannot overwrite non-directory with directory", "rename", path);
    }
    if (n.kind === "dir") {
      for (const [child, c] of n.children) this.put(c, there as DirNode, child, `${path}/${child}`, moved);
      return;
    }
    if (moved) {
      this.forget(there);
      at.children.set(name, n);
      return;
    }
    // A copy over a file: that file, with other content
    const f = there as FileNode;
    this.written -= f.bytes?.byteLength ?? 0;
    f.bytes = n.bytes;
    f.ref = n.ref;
    f.mtime = n.mtime;
  }

  async cp(src: string, dest: string, options?: CpOptions): Promise<void> {
    const n = this.find(src);
    if (!n) throw noEntry("cp", src);
    if (n.kind === "dir" && !options?.recursive) throw err("EISDIR", "is a directory", "cp", src);
    const c = this.copy(n, dest);
    const { at, name } = this.place(dest, "cp");
    this.put(c, at, name, dest, false);
  }

  async mv(src: string, dest: string): Promise<void> {
    const n = this.find(src);
    if (!n) throw noEntry("mv", src);
    const from = this.place(src, "mv");
    const { at, name } = this.place(dest, "mv");
    if (at === from.at && name === from.name) return;
    const there = at.children.get(name);
    // mv never merges two folders
    if (there?.kind === "dir" && n.kind === "dir" && there.children.size) throw err("ENOTEMPTY", "Directory not empty", "rename", dest);
    this.put(n, at, name, dest, true);
    from.at.children.delete(from.name);
  }

  resolvePath(base: string, path: string): string {
    return "/" + parts(path.startsWith("/") ? path : `${base}/${path}`).join("/");
  }

  getAllPaths(): string[] {
    const out: string[] = ["/"];
    const walk = (d: DirNode, at: string) => {
      for (const [name, c] of d.children) {
        out.push(at + name);
        if (c.kind === "dir") walk(c, `${at}${name}/`);
      }
    };
    walk(this.root, "/");
    return out;
  }

  async chmod(path: string, mode: number): Promise<void> {
    const n = this.find(path);
    if (!n) throw noEntry("chmod", path);
    n.mode = mode;
  }
  async symlink(_target: string, linkPath: string): Promise<void> {
    throw err("EPERM", "the company's files have no links (cp copies a file, /tmp takes links)", "symlink", linkPath);
  }
  link(existingPath: string, newPath: string): Promise<void> {
    return this.symlink(existingPath, newPath);
  }
  async readlink(path: string): Promise<string> {
    if (!this.find(path)) throw noEntry("readlink", path);
    throw err("EINVAL", "invalid argument", "readlink", path);
  }
  async realpath(path: string): Promise<string> {
    if (!this.find(path)) throw noEntry("realpath", path);
    return "/" + parts(path).join("/");
  }
  async utimes(path: string, _atime: Date, mtime: Date): Promise<void> {
    const n = this.find(path);
    if (!n) throw noEntry("utimes", path);
    n.mtime = mtime.getTime();
  }

  // ---------- After the command ----------

  /** What isn't as it was listed. */
  outcome(): { changes: ShellChange[]; gone: number[]; emptyFolders: string[] } {
    const changes: ShellChange[] = [];
    const emptyFolders: string[] = [];
    const here = new Set<number>();
    const walk = (d: DirNode, at: string) => {
      for (const [name, c] of [...d.children].sort(([a], [b]) => (a < b ? -1 : 1))) {
        const path = at + name;
        if (c.kind === "dir") {
          if (c.children.size) walk(c, path + "/");
          else if (c.made) emptyFolders.push(path + "/");
          continue;
        }
        if (c.was !== undefined) {
          here.add(c.was);
          if (c.ref === c.was && this.entries[c.was].path === path) continue;
        }
        changes.push({ path, ...(c.was !== undefined ? { was: c.was } : {}), content: c.bytes ? { bytes: c.bytes } : { ref: c.ref! } });
      }
    };
    walk(this.root, "");
    const gone: number[] = [];
    this.entries.forEach((_, ref) => {
      if (!here.has(ref)) gone.push(ref);
    });
    return { changes, gone, emptyFolders };
  }

  /** The new contents that a text command made of a file that isn't UTF-8
   *  text. `kept`: that file itself is still as it was. */
  garbled(): { path: string; of: string; kept: boolean }[] {
    const read = [...this.odd].filter(([ref]) => this.used.has(ref));
    if (!read.length) return [];
    const { changes, gone } = this.outcome();
    const lost = new Set(gone);
    for (const c of changes) if (c.was !== undefined && !("ref" in c.content && c.content.ref === c.was)) lost.add(c.was);
    const listed = new Set(this.entries.map((e) => e.path));
    const out: { path: string; of: string; kept: boolean }[] = [];
    for (const [ref, was] of read) {
      const of = this.entries[ref].path;
      const kept = !lost.has(ref);
      for (const c of changes) {
        // Right letters in another file that was there can be its own (echo é >> notes.md)
        const inItsPlace = !kept && (c.path === of || !listed.has(c.path));
        if ("bytes" in c.content && madeOf(c.content.bytes, was, inItsPlace)) out.push({ path: c.path, of, kept });
      }
    }
    return out;
  }
}
