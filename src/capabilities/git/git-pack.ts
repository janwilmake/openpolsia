// A minimal Git writer for Cloudflare Artifacts: build blob, tree and commit
// objects in memory, pack them, and push one commit over the smart HTTP
// receive-pack protocol (v1, which Artifacts supports for push).
//
// Why not isomorphic-git: the Artifacts binding and REST API can read repos
// (log, readTree, readBlob, readFile) but can't write files or commits, so a
// push is the only way in. We always push a full snapshot of one folder on top
// of the current branch head, which needs none of a Git client's working-tree,
// index, fetch or merge logic: objects + a pack + one ref update. That is a
// few hundred lines with no dependency and no filesystem shim.
//
// Format references: git's Documentation/gitformat-pack.txt (pack v2) and
// gitprotocol-http.txt / gitprotocol-pack.txt (pkt-line, receive-pack).
// Limits (Artifacts): 64 MiB per push, 50,000 objects per push, 32 MiB per
// file; callers keep well below them (see repos.ts).
//
// Memory: the pack is never joined into one buffer. Each object is hashed
// without copying (crypto.DigestStream), deflated on its own, and the push
// body is a Blob of those parts, with the pack's SHA-1 trailer computed
// incrementally over them.

export const ZERO_SHA = "0".repeat(40);

const enc = new TextEncoder();
const dec = new TextDecoder();

type Bytes = Uint8Array<ArrayBuffer>;

function concat(chunks: Uint8Array[]): Bytes {
  let n = 0;
  for (const c of chunks) n += c.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string): Bytes {
  const out = new Uint8Array(20);
  for (let i = 0; i < 20; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** SHA-1 of several parts, without joining them (crypto.DigestStream in
 *  Workers; one joined buffer where that isn't available, e.g. in Node). */
async function sha1Parts(parts: Uint8Array[]): Promise<ArrayBuffer> {
  const DS = (crypto as any).DigestStream;
  if (typeof DS !== "function") return crypto.subtle.digest("SHA-1", concat(parts));
  const ds = new DS("SHA-1");
  const w = ds.getWriter();
  for (const p of parts) await w.write(p);
  await w.close();
  return ds.digest;
}

async function deflate(data: Uint8Array): Promise<Bytes> {
  // "deflate" is the zlib format (RFC 1950), which is what packs store
  const stream = new Blob([data as Bytes]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export type GitObjectType = "commit" | "tree" | "blob";
const PACK_TYPE: Record<GitObjectType, number> = { commit: 1, tree: 2, blob: 3 };

export interface GitObject {
  type: GitObjectType;
  /** The object's content, without the "<type> <size>\0" header */
  body: Bytes;
  sha: string;
}

export async function gitObject(type: GitObjectType, body: Uint8Array): Promise<GitObject> {
  const b = body as Bytes;
  const sha = toHex(await sha1Parts([enc.encode(`${type} ${b.length}\0`), b]));
  return { type, body: b, sha };
}

/** The blob id Git gives these bytes (to compare files without reading them). */
export async function blobSha(content: Uint8Array): Promise<string> {
  return (await gitObject("blob", content)).sha;
}

/** True for a path Git accepts as a file in a tree: relative, no empty, ".",
 *  ".." or ".git" segments, no NUL or newline. */
export function isValidGitPath(path: string): boolean {
  if (!path || path.length > 1024 || /[\0\n\r]/.test(path)) return false;
  return path.split("/").every((s) => s !== "" && s !== "." && s !== ".." && s.toLowerCase() !== ".git");
}

interface Dir {
  files: Map<string, { sha: string; exec: boolean }>; // name -> blob
  dirs: Map<string, Dir>;
}

/** Git orders tree entries by name bytes, comparing a folder as "name/". */
function compareEntries(a: { name: string; dir: boolean }, b: { name: string; dir: boolean }): number {
  const x = enc.encode(a.name + (a.dir ? "/" : ""));
  const y = enc.encode(b.name + (b.dir ? "/" : ""));
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}

/**
 * Build the tree objects for a set of files (path -> blob sha). Returns the
 * root tree sha and every tree object. Paths must pass isValidGitPath, and no
 * path may be both a file and a folder (the caller filters those out).
 * Paths in `exec` are executable files (mode 100755), the rest 100644.
 */
export async function buildTrees(files: Map<string, string>, exec?: Set<string>): Promise<{ root: string; trees: GitObject[] }> {
  const root: Dir = { files: new Map(), dirs: new Map() };
  for (const [path, sha] of files) {
    const parts = path.split("/");
    let d = root;
    for (const p of parts.slice(0, -1)) {
      let next = d.dirs.get(p);
      if (!next) {
        next = { files: new Map(), dirs: new Map() };
        d.dirs.set(p, next);
      }
      d = next;
    }
    d.files.set(parts[parts.length - 1], { sha, exec: !!exec?.has(path) });
  }
  const trees: GitObject[] = [];
  async function write(d: Dir): Promise<string> {
    const entries: { name: string; dir: boolean; mode: string; sha: string }[] = [];
    for (const [name, sub] of d.dirs) entries.push({ name, dir: true, mode: "40000", sha: await write(sub) });
    for (const [name, f] of d.files) entries.push({ name, dir: false, mode: f.exec ? "100755" : "100644", sha: f.sha });
    entries.sort(compareEntries);
    const body = concat(entries.flatMap((e) => [enc.encode(`${e.mode} ${e.name}\0`), hexToBytes(e.sha)]));
    const obj = await gitObject("tree", body);
    trees.push(obj);
    return obj.sha;
  }
  return { root: await write(root), trees };
}

/** A person line value without the characters Git uses as delimiters. */
function ident(name: string, email: string, when: Date): string {
  const clean = (s: string) => s.replace(/[<>\n\r\0]/g, "").trim();
  return `${clean(name) || "OpenPolsia"} <${clean(email)}> ${Math.floor(when.getTime() / 1000)} +0000`;
}

export async function buildCommit(opts: {
  tree: string;
  parent?: string | null;
  authorName: string;
  authorEmail: string;
  message: string;
  when?: Date;
}): Promise<GitObject> {
  const when = opts.when || new Date();
  const who = ident(opts.authorName, opts.authorEmail, when);
  const msg = opts.message.replace(/\r\n?/g, "\n").replace(/\0/g, "").trim() || "Update";
  const lines = [`tree ${opts.tree}`];
  if (opts.parent && opts.parent !== ZERO_SHA) lines.push(`parent ${opts.parent}`);
  lines.push(`author ${who}`, `committer ${who}`, "", msg + "\n");
  return gitObject("commit", enc.encode(lines.join("\n")));
}

/** A version 2 pack of these objects, undeltified (every object whole), as a
 *  Blob of parts (see Memory above). */
export async function buildPack(all: GitObject[]): Promise<Blob> {
  // The same content twice (two equal files or folders) is one object
  const seen = new Set<string>();
  const objects = all.filter((o) => !seen.has(o.sha) && !!seen.add(o.sha));
  const head = new Uint8Array(12);
  head.set(enc.encode("PACK"), 0);
  const view = new DataView(head.buffer);
  view.setUint32(4, 2);
  view.setUint32(8, objects.length);
  const parts: Uint8Array[] = [head];
  for (const o of objects) {
    // Header: type and size, 4 bits of size in the first byte, then 7 per byte
    let size = o.body.length;
    const h: number[] = [];
    let byte = (PACK_TYPE[o.type] << 4) | (size & 0x0f);
    size = Math.floor(size / 16);
    while (size > 0) {
      h.push(byte | 0x80);
      byte = size & 0x7f;
      size = Math.floor(size / 128);
    }
    h.push(byte);
    parts.push(new Uint8Array(h), await deflate(o.body));
  }
  const trailer = new Uint8Array(await sha1Parts(parts));
  return new Blob([...(parts as Bytes[]), trailer]);
}

// ---------- pkt-line and the smart HTTP protocol ----------

function pktLine(s: string): Bytes {
  const data = enc.encode(s);
  return concat([enc.encode((data.length + 4).toString(16).padStart(4, "0")), data]);
}
const FLUSH = enc.encode("0000");

/** Split a pkt-line stream into its lines (flush packets left out). */
function readPktLines(buf: Uint8Array): string[] {
  const out: string[] = [];
  let i = 0;
  while (i + 4 <= buf.length) {
    const len = parseInt(dec.decode(buf.subarray(i, i + 4)), 16);
    if (Number.isNaN(len)) break;
    if (len < 4) {
      i += 4; // flush (0000), delim (0001) or response-end (0002)
      continue;
    }
    out.push(dec.decode(buf.subarray(i + 4, i + len)));
    i += len;
  }
  return out;
}

export interface PushTarget {
  /** The repo's https (or local http) remote, e.g. https://<acct>.artifacts.cloudflare.net/git/<ns>/<repo>.git */
  remote: string;
  /** A write-scoped repo token (the full string, with ?expires=) */
  token: string;
}

function gitHeaders(t: PushTarget, extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${t.token}`, "User-Agent": "git/openpolsia", ...extra };
}

/** Refs and capabilities the server advertises for a push. */
export async function advertisedRefs(t: PushTarget): Promise<{ refs: Map<string, string>; caps: Set<string> }> {
  const res = await fetch(`${t.remote}/info/refs?service=git-receive-pack`, {
    headers: gitHeaders(t),
    signal: AbortSignal.timeout(30_000)
  });
  if (!res.ok) throw new Error(`Git server refused to list refs (HTTP ${res.status})`);
  const lines = readPktLines(new Uint8Array(await res.arrayBuffer()));
  const refs = new Map<string, string>();
  let caps = new Set<string>();
  for (const raw of lines) {
    const line = raw.replace(/\n$/, "");
    if (line.startsWith("# service=")) continue;
    const [refPart, capPart] = line.split("\0");
    if (capPart !== undefined) caps = new Set(capPart.trim().split(" ").filter(Boolean));
    const m = refPart.match(/^([0-9a-f]{40}) (.+)$/);
    if (m && m[2] !== "capabilities^{}") refs.set(m[2], m[1]);
  }
  return { refs, caps };
}

/**
 * Update `ref` from `oldSha` to `newSha`, sending `pack`. Throws with the
 * server's reason when the push is refused (for example when the branch moved
 * since oldSha was read: Git then refuses the update instead of losing work).
 */
export async function pushPack(t: PushTarget, ref: string, oldSha: string, newSha: string, pack: Blob, caps: Set<string>): Promise<void> {
  await pushRefs(t, [{ ref, oldSha, newSha }], pack, caps);
}

export interface RefUpdate {
  ref: string;
  oldSha: string;
  newSha: string;
}

/**
 * Several ref updates with one pack: a Blob, or a stream (sent as it
 * arrives, so a large pack is never held in memory). With the server's
 * "atomic" capability they all happen or none. Throws with the server's
 * reason when any is refused, or with the stream's own error when reading
 * the pack failed.
 */
export async function pushRefs(t: PushTarget, updates: RefUpdate[], pack: Blob | ReadableStream<Uint8Array>, caps: Set<string>, timeoutMs = 60_000): Promise<void> {
  if (!updates.length) throw new Error("Nothing to push");
  const want = ["report-status", "atomic", "agent=openpolsia"].filter((c) => c.startsWith("agent=") || caps.has(c));
  const commands = concat([...updates.map((u, i) => pktLine(`${u.oldSha} ${u.newSha} ${u.ref}${i === 0 ? "\0" + want.join(" ") : ""}\n`)), FLUSH]);
  let body: Blob | ReadableStream<Uint8Array>;
  // The pack stream's own error (a size limit, a broken source): reported as it is
  let packError: unknown = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  // The source stops when the push ends early (an error, a refusal)
  const stopSource = (why: unknown) => reader?.cancel(why).catch(() => {});
  if (pack instanceof Blob) body = new Blob([commands, pack]);
  else {
    const r = pack.getReader();
    reader = r;
    let started = false;
    body = new ReadableStream<Uint8Array>({
      async pull(c) {
        if (!started) {
          started = true;
          return c.enqueue(commands);
        }
        try {
          const { value, done } = await r.read();
          if (done) c.close();
          else c.enqueue(value);
        } catch (e) {
          packError = e;
          c.error(e);
        }
      },
      cancel(reason) {
        return r.cancel(reason);
      }
    });
  }
  let res: Response;
  try {
    try {
      res = await fetch(`${t.remote}/git-receive-pack`, {
        method: "POST",
        headers: gitHeaders(t, {
          "Content-Type": "application/x-git-receive-pack-request",
          Accept: "application/x-git-receive-pack-result"
        }),
        body,
        signal: AbortSignal.timeout(timeoutMs),
        // Node's fetch needs this for a stream body; Workers ignore it
        ...(body instanceof ReadableStream ? { duplex: "half" } : {})
      } as RequestInit);
    } catch (e) {
      throw packError || e;
    }
    const out = new Uint8Array(await res.arrayBuffer());
    if (packError) throw packError;
    if (!res.ok) throw new Error(`Git push failed (HTTP ${res.status}): ${dec.decode(out.subarray(0, 200))}`);
    return checkReport(out, updates, want);
  } finally {
    // Read to the end on success; on any early end the source must stop too
    await stopSource(new Error("push ended"));
  }
}

function checkReport(out: Uint8Array, updates: RefUpdate[], want: string[]): void {
  if (!want.includes("report-status")) return;
  const lines = readPktLines(out).map((l) => l.replace(/\n$/, ""));
  const unpack = lines.find((l) => l.startsWith("unpack "));
  if (unpack && unpack !== "unpack ok") throw new Error(`Git push failed: ${unpack.slice(0, 200)}`);
  const ng = lines.find((l) => l.startsWith("ng "));
  if (ng) throw new Error(`Git push refused: ${ng.slice(3, 200)}`);
  if (updates.some((u) => !lines.includes(`ok ${u.ref}`))) throw new Error(`Git push not confirmed: ${lines.join(" | ").slice(0, 200)}`);
}
