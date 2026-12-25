// A Linux container a Durable Object starts itself (wrangler.json
// containers, scheduling_policy "durable_object"), on Cloudflare's own Debian
// image: no Docker image of ours to build or keep. What the video compressor
// (video-press.ts) and the cloud computer (computer.ts) both need: one
// command, and a file in or out as a stream over exec's stdin and stdout, so
// the container itself never gets a link, a key or a token.

export const BOX_IMAGE = "cloudflare/debian-trixie";
/** Debian's packages, over plain HTTP as Debian has it (apt checks their signatures) */
export const DEBIAN_MIRROR = "deb.debian.org";

export interface Exec {
  stdout: ReadableStream | null;
  exitCode: Promise<number>;
  output(): Promise<{ stdout: ArrayBuffer; stderr: ArrayBuffer; exitCode: number }>;
}
export interface Box {
  running: boolean;
  start(o: Record<string, unknown>): void;
  destroy(): Promise<void>;
  setInactivityTimeout(ms: number): Promise<void>;
  interceptOutboundHttp(host: string, to: unknown): Promise<void>;
  interceptAllOutboundHttp(to: unknown): Promise<void>;
  interceptOutboundHttps(host: string, to: unknown): Promise<void>;
  snapshotContainer(o: { name: string }): Promise<{ id: string; size: number; name?: string }>;
  exec(cmd: string[], o?: Record<string, unknown>): Promise<Exec>;
}
/** A Durable Object's container, if it has one */
export const boxOf = (ctx: DurableObjectState): Box | undefined => (ctx as unknown as { container?: Box }).container;

/** The shell command that installs Debian packages */
export const aptInstall = (packages: string) =>
  `export DEBIAN_FRONTEND=noninteractive APT="-o Acquire::EnableSrvRecords=false" && apt-get $APT update -qq && apt-get $APT install -y -qq --no-install-recommends ${packages} >/dev/null`;

/** It didn't answer in time */
export class BoxSlow extends Error {}
/** This work, at most `ms` long and until `stop`: what it started in the
 *  container is killed then (exec's signal), and nobody waits for it */
export async function inTime<T>(ms: number | undefined, work: (signal: AbortSignal) => Promise<T>, stop?: AbortSignal): Promise<T> {
  stop?.throwIfAborted();
  const c = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = () => {};
  const over = new Promise<never>((_, no) => {
    const end = (e: unknown) => (c.abort(e), no(e));
    if (ms) timer = setTimeout(() => end(new BoxSlow(`no answer in ${Math.round(ms / 1000)} s`)), ms);
    stop?.addEventListener("abort", (stopped = () => end(stop.reason)), { once: true });
  });
  const w = work(c.signal);
  // (the one that lost: nobody asks for its error)
  for (const p of [w, over]) p.catch(() => {});
  try {
    return await Promise.race([w, over]);
  } finally {
    clearTimeout(timer);
    stop?.removeEventListener("abort", stopped);
  }
}

/** One shell command in the container: what it printed; throws when it fails, or takes longer than `ms` */
export async function boxSh(box: Box, cmd: string, { ms, ...o }: Record<string, unknown> & { ms?: number } = {}): Promise<string> {
  const r = await inTime(ms, async (signal) => (await box.exec(["sh", "-c", cmd], { ...o, stdout: "pipe", stderr: "pipe", ...(ms ? { signal } : {}) })).output());
  const text = (b: ArrayBuffer) => new TextDecoder().decode(b).trim();
  if (r.exitCode !== 0) throw new Error(`exit ${r.exitCode}: ${text(r.stderr).slice(-200)}`);
  return text(r.stdout);
}

/** A short text into a shell command's stdin; its exit code. For a file: boxFill */
export async function boxIn(box: Box, cmd: string, body: ReadableStream, signal?: AbortSignal): Promise<number> {
  const p = await box.exec(["sh", "-c", cmd], { stdin: body, stdout: "ignore", stderr: "ignore", ...(signal ? { signal } : {}) });
  return p.exitCode;
}

// Files in and out go in parts, each written (or taken) before the next is
// read: exec's own streams don't promise to hold back a fast sender, and an
// 839 MB file from R2 filled the object's memory (128 MB for all it does).

/** One part. A file on its way takes two or three times this of memory, and
 *  four can be at once on a cloud computer */
export const BOX_PART = 4 * 1024 * 1024;
const PART_MS = 60_000;
const PART_TRIES = 3;
/** The container didn't take a part: its disk is full, or it is gone */
export class BoxFull extends Error {}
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
 *  after it goes); the file's size then. `skip`: bytes of the stream to leave
 *  out first. `wrote`: how far it is. Never more than `most` bytes (`over`) */
export async function boxFill(box: Box, file: string, body: ReadableStream, o: { at?: number; skip?: number; most?: number; over?: () => Error; wrote?: (at: number) => void; signal?: AbortSignal } = {}): Promise<number> {
  const f = shq(file);
  let at = o.at ?? 0;
  let skip = o.skip ?? 0;
  const buf = new Uint8Array(BOX_PART);
  let n = 0;
  const flush = async () => {
    const bytes = buf.subarray(0, n);
    // (first back to where this part begins: a try before it may have written some)
    const cmd = `dd if=/dev/null of=${f} bs=1 seek=${at} 2>/dev/null && cat >> ${f} && [ "$(wc -c < ${f})" -eq ${at + n} ]`;
    await part(box, o.signal, async (signal) => {
      if ((await boxIn(box, cmd, new Blob([bytes]).stream(), signal)) !== 0) throw new BoxFull("not written");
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
      if (skip) {
        const k = Math.min(skip, c.byteLength);
        skip -= k;
        c = c.subarray(k);
      }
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
