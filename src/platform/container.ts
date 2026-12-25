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

/** A stream into a shell command's stdin (`cat > file`); its exit code */
export async function boxIn(box: Box, cmd: string, body: ReadableStream, signal?: AbortSignal): Promise<number> {
  const p = await box.exec(["sh", "-c", cmd], { stdin: body, stdout: "ignore", stderr: "ignore", ...(signal ? { signal } : {}) });
  return p.exitCode;
}

/** What a command prints, exactly `size` bytes of it, as a stream R2 and
 *  fetch take (they need the length) */
export async function boxOut(box: Box, cmd: string[], size: number, signal?: AbortSignal): Promise<ReadableStream> {
  const p = await box.exec(cmd, { stdout: "pipe", stderr: "ignore", ...(signal ? { signal } : {}) });
  return p.stdout!.pipeThrough(new FixedLengthStream(size));
}
