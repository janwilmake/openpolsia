// Files into and out of a container (container.ts), for its users behind
// late(): not in container.ts, which every server loads.
//
// Files in and out go in parts, each written (or taken) before the next is
// read: exec's own streams don't promise to hold back a fast sender, and an
// 839 MB file from R2 filled the object's memory (128 MB for all it does).
import { boxIn, inTime, type Box } from "./container";

/** One part. A file on its way takes two or three times this of memory, and
 *  four can be at once on a cloud computer */
export const BOX_PART = 4 * 1024 * 1024;
const PART_MS = 60_000;
const PART_TRIES = 3;
/** The container didn't take a part: its disk is full, or it is gone */
export class BoxFull extends Error {}
/** What was written before isn't all there any more: a program deleted or cut it */
export class BoxLost extends Error {}
const shq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** One part, tried again: it is still in memory, or still on the disk */
async function part<T>(box: Box, signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await inTime(PART_MS, work, signal);
    } catch (e) {
      if (signal?.aborted || tries >= PART_TRIES || !box.running) throw e;
      await new Promise((r) => setTimeout(r, 300 * tries));
    }
  }
}

/** A stream into a file of the container, from byte `at` on (what is there
 *  after it goes); the file's size then. `wrote`: how far it is. Never more
 *  than `most` bytes (`over`) */
export async function boxFill(box: Box, file: string, body: ReadableStream, o: { at?: number; most?: number; over?: () => Error; wrote?: (at: number) => void; signal?: AbortSignal } = {}): Promise<number> {
  const f = shq(file);
  let at = o.at ?? 0;
  const buf = new Uint8Array(BOX_PART);
  let n = 0;
  const flush = async () => {
    const bytes = buf.subarray(0, n);
    // (first back to where this part begins: a try before it may have written some.
    // A file shorter than that would be filled up with zeros)
    const cmd = `${at ? `[ "$(wc -c 2>/dev/null < ${f} || echo 0)" -ge ${at} ] || exit 3; ` : ""}dd if=/dev/null of=${f} bs=1 seek=${at} 2>/dev/null && cat >> ${f} && [ "$(wc -c < ${f})" -eq ${at + n} ]`;
    await part(box, o.signal, async (signal) => {
      const exit = await boxIn(box, cmd, new Blob([bytes]).stream(), signal);
      if (exit !== 0) throw exit === 3 ? new BoxLost("cut off") : new BoxFull("not written");
    });
    at += n;
    n = 0;
    o.wrote?.(at);
  };
  const r = (body as ReadableStream<Uint8Array>).getReader();
  const stop = () => void r.cancel(o.signal!.reason).catch(() => {});
  o.signal?.addEventListener("abort", stop, { once: true });
  try {
    for (;;) {
      const { done, value } = await r.read();
      o.signal?.throwIfAborted();
      if (done) break;
      let c = value;
      while (c.byteLength) {
        const k = Math.min(c.byteLength, BOX_PART - n);
        if (o.most !== undefined && at + n + k > o.most) throw o.over?.() ?? new BoxFull("too large");
        buf.set(c.subarray(0, k), n);
        n += k;
        c = c.subarray(k);
        if (n === BOX_PART) await flush();
      }
    }
    if (n || !at) await flush();
    return at;
  } catch (e) {
    r.cancel(e).catch(() => {});
    throw e;
  } finally {
    o.signal?.removeEventListener("abort", stop);
  }
}

/** A file of the container, exactly `size` bytes of it, as a stream R2 and
 *  fetch take (they need the length). It ends in an error when the file is
 *  shorter by then. Or what a command prints: run again for each part, so
 *  only for little, and only when it prints the same each time */
export function boxRead(box: Box, from: string | { cmd: string }, size: number, signal?: AbortSignal): ReadableStream {
  const tail = (at: number) => (typeof from === "string" ? `tail -c +${at + 1} ${shq(from)}` : `${from.cmd} | tail -c +${at + 1}`);
  const { readable, writable } = new FixedLengthStream(size);
  const w = writable.getWriter();
  const stop = () => void w.abort(signal!.reason).catch(() => {});
  signal?.addEventListener("abort", stop, { once: true });
  void (async () => {
    try {
      for (let at = 0; at < size; ) {
        const n = Math.min(BOX_PART, size - at);
        const bytes = await part(box, signal, async (s) => {
          const p = await box.exec(["sh", "-c", `${tail(at)} | head -c ${n}`], { stdout: "pipe", stderr: "ignore", signal: s });
          const b = (await p.output()).stdout;
          if (b.byteLength !== n) throw new Error("the file is shorter than it was");
          return b;
        });
        // (waits until it is taken)
        await w.write(new Uint8Array(bytes));
        at += n;
      }
      await w.close();
    } catch (e) {
      await w.abort(e).catch(() => {});
    } finally {
      signal?.removeEventListener("abort", stop);
    }
  })();
  return readable;
}
