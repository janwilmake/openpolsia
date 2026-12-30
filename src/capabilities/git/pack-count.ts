// How many objects a Git pack really holds, read to its end as it streams:
// each object's data is followed to where it stops (its deflate codes; the
// data itself isn't kept), and it must be as long as the object says. Then
// the pack's own SHA-1 at the end must be that of what came before it. So a
// pack that was cut off, or holds less than its header says, is an error and
// never a number. For the transfer to the EU (repos.ts transferToEu), and
// goes with it.
//
// A pack doesn't say how long an object is packed, and DecompressionStream
// doesn't say where it stopped, hence the reading by hand.
// Formats: gitformat-pack.txt, RFC 1950 (zlib), RFC 1951 (deflate).
import { createHash } from "node:crypto";
import { ImportError } from "./git-import";

export class PackError extends ImportError {}
const cutOff = () => new PackError("The pack was cut off.");
const broken = () => new PackError("The pack is broken.");

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const distExtra = (s: number) => (s < 4 ? 0 : (s >> 1) - 1);
const CODE_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** A code: how many of each length, the symbols in order, and the short
 *  codes (up to 9 bits) by the bits themselves: symbol << 4 | length */
interface Code {
  count: Uint16Array;
  symbols: Uint16Array;
  fast: Uint16Array;
}
function codeOf(lengths: Uint8Array): Code {
  const count = new Uint16Array(16);
  for (const l of lengths) count[l]++;
  count[0] = 0;
  const at = new Uint16Array(16);
  const next = new Uint16Array(16);
  for (let l = 1, code = 0; l < 16; l++) {
    at[l] = at[l - 1] + count[l - 1];
    next[l] = code = (code + count[l - 1]) << 1;
  }
  const symbols = new Uint16Array(lengths.length);
  const fast = new Uint16Array(512);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (!l) continue;
    symbols[at[l]++] = s;
    const code = next[l]++;
    if (l > 9) continue;
    let bits = 0;
    for (let i = 0; i < l; i++) bits |= ((code >> i) & 1) << (l - 1 - i);
    for (let i = bits; i < 512; i += 1 << l) fast[i] = (s << 4) | l;
  }
  return { count, symbols, fast };
}
const FIXED = codeOf(Uint8Array.from({ length: 288 }, (_, i) => (i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8)));
const FIXED_DIST = codeOf(new Uint8Array(30).fill(5));

class PackReader {
  private chunk: Uint8Array = new Uint8Array(0);
  private p = 0;
  private hold = 0;
  private bits = 0;
  private hash = createHash("sha1");
  length = 0;
  /** The last 20 bytes that came: the pack's own SHA-1 once it ends */
  private tail: Uint8Array = new Uint8Array(0);
  constructor(private r: ReadableStreamDefaultReader<Uint8Array>) {}

  /** The next bytes; false at the end */
  private async more(): Promise<boolean> {
    for (;;) {
      const { value, done } = await this.r.read();
      if (done) return false;
      if (!value.byteLength) continue;
      this.length += value.byteLength;
      const all = new Uint8Array(this.tail.length + value.length);
      all.set(this.tail);
      all.set(value, this.tail.length);
      const keep = Math.max(all.length - 20, 0);
      this.hash.update(all.subarray(0, keep));
      this.tail = all.slice(keep);
      this.chunk = value;
      this.p = 0;
      return true;
    }
  }
  /** At least n bits (at most 24) in hold */
  private async need(n: number) {
    while (this.bits < n) {
      if (this.p === this.chunk.length && !(await this.more())) throw cutOff();
      this.hold |= this.chunk[this.p++] << this.bits;
      this.bits += 8;
    }
  }
  private take(n: number): number {
    const v = this.hold & ((1 << n) - 1);
    this.hold >>>= n;
    this.bits -= n;
    return v;
  }
  private async get(n: number): Promise<number> {
    if (this.bits < n) await this.need(n);
    return this.take(n);
  }
  byte = () => this.get(8);
  async skip(n: number) {
    // (whole bytes only)
    for (; n && this.bits; n--) this.take(8);
    while (n) {
      if (this.p === this.chunk.length && !(await this.more())) throw cutOff();
      const k = Math.min(n, this.chunk.length - this.p);
      this.p += k;
      n -= k;
    }
  }
  /** The next symbol; 15 bits are in hold (a pack has 20 bytes after the last code) */
  private symbol(c: Code): number {
    const f = c.fast[this.hold & 511];
    if (f) {
      this.hold >>>= f & 15;
      this.bits -= f & 15;
      return f >> 4;
    }
    for (let l = 1, code = 0, first = 0, index = 0; l < 16; l++) {
      code |= (this.hold >>> (l - 1)) & 1;
      const n = c.count[l];
      if (code - n < first) {
        this.take(l);
        return c.symbols[index + code - first];
      }
      index += n;
      first = (first + n) << 1;
      code <<= 1;
    }
    throw broken();
  }
  private async codes(): Promise<[Code, Code]> {
    const nlen = (await this.get(5)) + 257;
    const ndist = (await this.get(5)) + 1;
    const ncode = (await this.get(4)) + 4;
    const l = new Uint8Array(19);
    for (let i = 0; i < ncode; i++) l[CODE_ORDER[i]] = await this.get(3);
    const c = codeOf(l);
    const lengths = new Uint8Array(nlen + ndist);
    for (let i = 0; i < lengths.length; ) {
      if (this.bits < 15) await this.need(15);
      const s = this.symbol(c);
      if (s < 16) {
        lengths[i++] = s;
        continue;
      }
      if (s === 16 && !i) throw broken();
      const again = s === 16 ? 3 + (await this.get(2)) : s === 17 ? 3 + (await this.get(3)) : 11 + (await this.get(7));
      if (i + again > lengths.length) throw broken();
      lengths.fill(s === 16 ? lengths[i - 1] : 0, i, (i += again));
    }
    return [codeOf(lengths.subarray(0, nlen)), codeOf(lengths.subarray(nlen))];
  }
  /** Past one zlib stream; how long its data is */
  async inflate(): Promise<number> {
    const head = ((await this.byte()) << 8) | (await this.byte());
    if (((head >> 8) & 15) !== 8 || head % 31 || head & 32) throw broken();
    let size = 0;
    for (let last = 0; !last; ) {
      last = await this.get(1);
      const type = await this.get(2);
      if (type === 3) throw broken();
      if (type === 0) {
        this.take(this.bits & 7);
        const n = await this.get(16);
        if ((n ^ 0xffff) !== (await this.get(16))) throw broken();
        await this.skip(n);
        size += n;
        continue;
      }
      const [lit, dist] = type === 1 ? [FIXED, FIXED_DIST] : await this.codes();
      for (;;) {
        if (this.bits < 15) await this.need(15);
        const s = this.symbol(lit);
        if (s < 256) {
          size++;
          continue;
        }
        if (s === 256) break;
        if (s > 285) throw broken();
        size += LEN_BASE[s - 257] + (LEN_EXTRA[s - 257] && (await this.get(LEN_EXTRA[s - 257])));
        if (this.bits < 15) await this.need(15);
        const d = this.symbol(dist);
        if (d > 29) throw broken();
        if (d > 3) await this.get(distExtra(d));
      }
    }
    this.take(this.bits & 7);
    await this.skip(4);
    return size;
  }
  /** Only the 20 bytes of its SHA-1 are left, and they are right */
  async end() {
    await this.skip(20);
    if (this.bits || this.p < this.chunk.length || (await this.more())) throw new PackError("The pack has more in it than it says.");
    const sum = this.hash.digest();
    if (this.tail.length !== 20 || this.tail.some((b, i) => b !== sum[i])) throw new PackError("The pack's checksum is wrong.");
  }
}

/** The number of objects and bytes, once the whole pack came in and is right */
export async function countPack(pack: ReadableStream<Uint8Array>): Promise<{ objects: number; bytes: number }> {
  const stream = pack.getReader();
  try {
    const r = new PackReader(stream);
    const word = async () => (((await r.byte()) << 24) | ((await r.byte()) << 16) | ((await r.byte()) << 8) | (await r.byte())) >>> 0;
    if ((await word()) !== 0x5041434b || ((await word()) & ~1) !== 2) throw broken();
    const says = await word();
    let n = 0;
    for (; n < says; n++) {
      let b = await r.byte();
      const type = (b >> 4) & 7;
      let size = b & 15;
      for (let at = 16; b & 128; at *= 128) size += ((b = await r.byte()) & 127) * at;
      if (type === 0 || type === 5) throw broken();
      if (type === 6) while ((await r.byte()) & 128);
      if (type === 7) await r.skip(20);
      if ((await r.inflate()) !== size) throw broken();
    }
    await r.end();
    return { objects: n, bytes: r.length };
  } finally {
    await stream.cancel().catch(() => {});
  }
}
