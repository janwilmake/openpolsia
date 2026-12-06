// A small tar reader for uploads over MCP (mcp-upload.ts): reads a tar from
// a stream (a .tar.gz goes through gunzip() first) in
// 512-byte headers: ustar (with its prefix field), pax extended headers
// (path and size; global headers are skipped) and GNU long names. Only
// regular files are returned with their bytes; folders are skipped; links,
// devices and anything else are returned as "other" (never followed, their
// data skipped). Limits: the number of entries and the bytes of all files
// together, checked before any data is read (so a small .tar.gz that
// unpacks to a lot stops early). Paths are returned as written in the
// archive: the caller checks them.

import { createGunzip } from "node:zlib";

const BLOCK = 512;
/** A pax header or GNU long name larger than this is refused */
const META_MAX = 64 * 1024;

export class TarError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message);
  }
}

export interface TarEntry {
  path: string;
  kind: "file" | "other";
  /** The tar type flag ("2" symlink, "1" hard link, "3"/"4" device, ...) */
  typeflag: string;
  /** Files only */
  bytes?: Uint8Array;
}

export interface TarLimits {
  /** Headers of files, folders and other entries together */
  maxEntries: number;
  /** All files' bytes together (and skipped data of other entries) */
  maxBytes: number;
}

/** Exact reads from a stream of chunks. */
export class ByteReader {
  private chunks: Uint8Array[] = [];
  private have = 0;
  private done = false;
  constructor(private r: ReadableStreamDefaultReader<Uint8Array>) {}

  private async fill(n: number) {
    while (this.have < n && !this.done) {
      const { value, done } = await this.r.read();
      if (done) this.done = true;
      else if (value?.byteLength) {
        this.chunks.push(value);
        this.have += value.byteLength;
      }
    }
  }

  /** n bytes, or fewer at the end of the stream. */
  async read(n: number): Promise<Uint8Array> {
    await this.fill(n);
    const take = Math.min(n, this.have);
    const out = new Uint8Array(take);
    let off = 0;
    while (off < take) {
      const c = this.chunks[0];
      const k = Math.min(c.byteLength, take - off);
      out.set(c.subarray(0, k), off);
      off += k;
      if (k === c.byteLength) this.chunks.shift();
      else this.chunks[0] = c.subarray(k);
    }
    this.have -= take;
    return out;
  }

  /** The first n bytes without taking them. */
  async peek(n: number): Promise<Uint8Array> {
    await this.fill(n);
    const out = new Uint8Array(Math.min(n, this.have));
    let off = 0;
    for (const c of this.chunks) {
      if (off >= out.length) break;
      const k = Math.min(c.byteLength, out.length - off);
      out.set(c.subarray(0, k), off);
      off += k;
    }
    return out;
  }

  /** The rest as a stream (what was peeked included). */
  rest(): ReadableStream<Uint8Array> {
    const self = this;
    return new ReadableStream<Uint8Array>({
      async pull(c) {
        if (self.chunks.length) {
          const chunk = self.chunks.shift()!;
          self.have -= chunk.byteLength;
          c.enqueue(chunk);
          return;
        }
        if (self.done) return c.close();
        const { value, done } = await self.r.read();
        if (done) {
          self.done = true;
          c.close();
        } else if (value?.byteLength) c.enqueue(value);
      },
      cancel(reason) {
        return self.r.cancel(reason);
      }
    });
  }

  async skip(n: number): Promise<number> {
    let left = n;
    while (left > 0) {
      const b = await this.read(Math.min(left, 64 * 1024));
      if (!b.byteLength) break;
      left -= b.byteLength;
    }
    return n - left;
  }

  cancel() {
    this.r.cancel().catch(() => {});
  }
}

/** Input is fed to zlib in pieces of this size, and only when the output so
 *  far was read: what one piece unpacks to stays small (deflate is at most
 *  about 1:1000), so a .tar.gz that unpacks to a lot can't fill the memory
 *  before readTar's limits stop it. */
const GUNZIP_PIECE = 4 * 1024;

/** A gzip stream unpacked. node:zlib, not DecompressionStream("gzip"): tar
 *  on macOS (bsdtar) pads what it writes to a pipe (tar czf - ... | curl)
 *  with zeros to a 10240-byte block, after the end of the gzip data, and
 *  DecompressionStream refuses any bytes there ("Trailing bytes after end of
 *  compressed data"); zlib skips zero padding, as gzip does. */
export function gunzip(input: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = input.getReader();
  const z = createGunzip();
  const out: Uint8Array[] = [];
  let ended = false;
  let failed: unknown = null;
  let inputDone = false;
  /** What was read from the input and not fed yet */
  let left: Uint8Array = new Uint8Array(0);
  let wake: (() => void) | null = null;
  const poke = () => {
    const w = wake;
    wake = null;
    w?.();
  };
  z.on("data", (d: Uint8Array) => {
    out.push(d);
    poke();
  });
  z.on("end", () => {
    ended = true;
    poke();
  });
  /** Rejects the write in progress: on bad data zlib emits "error" and
   *  never calls the write's callback (workerd), so without this a corrupt
   *  .tar.gz would hang the upload */
  let rejectFeed: ((e: unknown) => void) | null = null;
  z.on("error", (e: unknown) => {
    failed = e;
    rejectFeed?.(e);
    poke();
  });
  const feed = (piece: Uint8Array) =>
    new Promise<void>((res, rej) => {
      rejectFeed = rej;
      z.write(piece, (e?: Error | null) => (e ? rej(e) : res()));
    }).finally(() => (rejectFeed = null));
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      for (;;) {
        if (out.length) return c.enqueue(out.shift()!);
        if (failed) throw failed;
        if (ended) return c.close();
        if (inputDone) {
          await new Promise<void>((r) => (wake = r));
          continue;
        }
        if (!left.byteLength) {
          const { value, done } = await reader.read();
          if (done) {
            inputDone = true;
            z.end();
            continue;
          }
          left = value;
          continue;
        }
        const piece = left.subarray(0, GUNZIP_PIECE);
        left = left.subarray(piece.byteLength);
        await feed(piece);
        // Hand on what this piece unpacked to; the next pull feeds the next piece
        if (out.length) {
          while (out.length) c.enqueue(out.shift()!);
          return;
        }
      }
    },
    cancel(reason) {
      z.destroy();
      return reader.cancel(reason);
    }
  });
}

export const isGzip = (b: Uint8Array) => b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b;
/** A tar header (ustar or GNU magic at 257) */
export const isTar = (b: Uint8Array) => b.length >= 262 && ascii(b, 257, 5) === "ustar";

function ascii(b: Uint8Array, at: number, len: number): string {
  let s = "";
  for (let i = at; i < at + len && i < b.length; i++) s += String.fromCharCode(b[i]);
  return s;
}

/** A NUL-terminated field as UTF-8. */
function cstr(b: Uint8Array, at: number, len: number): string {
  let end = at;
  while (end < at + len && b[end] !== 0) end++;
  return new TextDecoder().decode(b.subarray(at, end));
}

/** A number field: octal text, or GNU base-256 (high bit set). */
function num(b: Uint8Array, at: number, len: number): number {
  if (b[at] & 0x80) {
    let n = b[at] & 0x7f;
    for (let i = at + 1; i < at + len; i++) n = n * 256 + b[i];
    return n;
  }
  const s = ascii(b, at, len).replace(/[\0 ]+$/g, "").trim();
  if (!s) return 0;
  if (!/^[0-7]+$/.test(s)) return NaN;
  return parseInt(s, 8);
}

function checksumOk(h: Uint8Array): boolean {
  const want = num(h, 148, 8);
  let unsigned = 0;
  let signed = 0;
  for (let i = 0; i < BLOCK; i++) {
    const v = i >= 148 && i < 156 ? 32 : h[i];
    unsigned += v;
    signed += v > 127 ? v - 256 : v;
  }
  return want === unsigned || want === signed;
}

/** pax records: "<len> <key>=<value>\n" */
function paxRecords(b: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < b.length) {
    let sp = i;
    while (sp < b.length && sp - i < 20 && b[sp] !== 0x20) sp++;
    const len = parseInt(ascii(b, i, sp - i), 10);
    // len counts the whole record in bytes, its newline included
    if (!(len > sp - i + 1) || i + len > b.length) break;
    const rec = new TextDecoder().decode(b.subarray(sp + 1, i + len - 1));
    const eq = rec.indexOf("=");
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

const pad = (n: number) => (BLOCK - (n % BLOCK)) % BLOCK;

/** Every entry of a tar stream, in order (files with their bytes). */
export async function readTar(stream: ReadableStream<Uint8Array>, limits: TarLimits): Promise<TarEntry[]> {
  const r = new ByteReader(stream.getReader());
  const out: TarEntry[] = [];
  let entries = 0;
  let bytes = 0;
  let longName: string | null = null;
  let pax: Record<string, string> = {};
  try {
    for (;;) {
      const h = await r.read(BLOCK);
      if (h.byteLength === 0) break;
      if (h.byteLength < BLOCK) throw new TarError(400, "The tar archive is cut off.");
      // End of archive: a zero block (the second one, and anything after it, isn't read)
      if (h.every((x) => x === 0)) break;
      if (!checksumOk(h)) throw new TarError(400, "This isn't a valid tar archive (a header's checksum is wrong).");
      const typeflag = h[156] === 0 ? "0" : String.fromCharCode(h[156]);
      let size = num(h, 124, 12);
      if (pax.size !== undefined && /^\d+$/.test(pax.size)) size = Number(pax.size);
      if (!Number.isFinite(size) || size < 0) throw new TarError(400, "This isn't a valid tar archive (a size is wrong).");

      // Headers that describe the next entry
      if (typeflag === "x" || typeflag === "g" || typeflag === "L" || typeflag === "K") {
        if (size > META_MAX) throw new TarError(400, "A tar header is too large.");
        // Counted like files (with their header block): an archive of
        // nothing but such headers stops at maxBytes too
        bytes += BLOCK + size;
        if (bytes > limits.maxBytes) throw new TarError(413, `The files unpack to more than ${Math.round(limits.maxBytes / 1024 / 1024)} MB.`);
        const data = await r.read(size);
        if (data.byteLength < size) throw new TarError(400, "The tar archive is cut off.");
        await r.skip(pad(size));
        if (typeflag === "x") pax = paxRecords(data);
        else if (typeflag === "L") longName = cstr(data, 0, data.byteLength);
        // g (global pax) and K (GNU long link name): nothing we use
        continue;
      }

      if (++entries > limits.maxEntries) throw new TarError(400, `The archive has more than ${limits.maxEntries} entries.`);
      let name = cstr(h, 0, 100);
      // POSIX ustar ("ustar\0"): a prefix field before the name (GNU's
      // "ustar  " uses those bytes for other things)
      if (ascii(h, 257, 6) === "ustar\0") {
        const prefix = cstr(h, 345, 155);
        if (prefix) name = prefix + "/" + name;
      }
      if (longName !== null) name = longName;
      if (pax.path !== undefined) name = pax.path;
      longName = null;
      pax = {};

      if (bytes + size > limits.maxBytes) throw new TarError(413, `The files unpack to more than ${Math.round(limits.maxBytes / 1024 / 1024)} MB.`);
      bytes += size;
      if (typeflag === "0" || typeflag === "7") {
        const data = await r.read(size);
        if (data.byteLength < size) throw new TarError(400, "The tar archive is cut off.");
        await r.skip(pad(size));
        out.push({ path: name, kind: "file", typeflag, bytes: data });
        continue;
      }
      // Folders: nothing to keep. Links, devices, FIFOs, sparse files and
      // unknown kinds: reported, their data skipped
      await r.skip(size + pad(size));
      if (typeflag !== "5") out.push({ path: name, kind: "other", typeflag });
    }
  } finally {
    r.cancel();
  }
  return out;
}
