// Making a post's video smaller, or an MP4 with H.264, when a network
// wouldn't take it as it is (social-video.ts decides when; the length stays
// the same). ffmpeg runs in a Cloudflare Container that a Durable Object
// starts itself (wrangler.json containers, scheduling_policy
// "durable_object"), on Cloudflare's own Debian image: no Docker image of
// ours to build or keep. One object per company, file version and size, so
// two networks with the same limit share one result.
//
//   begin(job)  starts it, or goes on with the one that runs or is done
//   status()    how far it is; done: the R2 key of the result
//
// Its own alarm goes through the phases (each saved, so a restart goes on or
// starts the container again, PRESS_TRIES times at most):
//   start -> install (ffmpeg, from Debian's signed packages) -> load (the
//   file from R2 into the container's disk, over exec's stdin) -> run
//   (ffmpeg, detached) -> poll -> store (to R2, over exec's stdout) -> done
// It has no internet but Debian's mirror, for the install (PressMirror):
// ffmpeg reads files strangers may have made.
// The container gets no link, no key and no token: only the bytes. What it
// writes goes to mcp-large/<companyId>/press/..., in the company's region,
// deleted by the bucket's rule after a day (region-files.ts).
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { companyRegion, inRegion } from "../../platform/company-region";
import { firstHere } from "../../platform/fresh-server";
import { pressPrefix, regionEnv } from "../../platform/region-files";
import type { Env } from "../../platform/types";

declare module "../../platform/types" {
  interface Env {
    /** The video compressor (video-press.ts) */
    VIDEO_PRESS?: DurableObjectNamespace;
  }
}

/** Is there a compressor here? Not in local dev: it needs Cloudflare's containers */
export const pressAvailable = (env: Partial<Env>) => !!env.VIDEO_PRESS && !(env as { LOCAL_DEV?: string }).LOCAL_DEV;

export interface PressJob {
  companyId: string;
  /** The file's R2 key and the version that was approved */
  key: string;
  etag: string;
  size: number;
  /** The result is at most this big */
  maxBytes: number;
}
export type PressStatus =
  | { state: "working"; part: number }
  | { state: "done"; key: string; size: number; etag: string; width: number; height: number; seconds: number }
  | { state: "failed"; error: string };

export interface PressApi {
  begin(job: PressJob): Promise<PressStatus>;
  status(): Promise<PressStatus>;
}

/** The compressor for this file version and size, in the company's region. */
export async function pressFor(env: Env, job: Pick<PressJob, "companyId" | "etag" | "maxBytes">): Promise<PressApi> {
  const ns = inRegion(env.VIDEO_PRESS!, await companyRegion(env, job.companyId));
  return ns.get(ns.idFromName(`${job.companyId}:${job.etag}:${job.maxBytes}`)) as unknown as PressApi;
}

// ---------- What ffmpeg is asked ----------

/** Under this many bits a second the picture isn't worth posting */
const MIN_VIDEO_BPS = 250_000;
const MAX_VIDEO_BPS = 10_000_000;

export interface PressPlan {
  videoBps: number;
  audioBps: number;
  /** The longest side, at most (never made larger) */
  longSide: number;
  fps: number;
}

/** The quality that fits `seconds` in `maxBytes`, or null: too long for it.
 *  shrink: a second try after one that came out too large. */
export function pressPlan(seconds: number, maxBytes: number, shrink = 1): PressPlan | null {
  if (!(seconds > 0) || !(maxBytes > 0)) return null;
  const total = (maxBytes * 0.94 * 8 * shrink) / seconds;
  const audioBps = total < 800_000 ? 64_000 : 128_000;
  const videoBps = Math.min(MAX_VIDEO_BPS, Math.floor(total * 0.98 - audioBps));
  if (videoBps < MIN_VIDEO_BPS) return null;
  const longSide = videoBps < 700_000 ? 640 : videoBps < 1_500_000 ? 960 : videoBps < 3_000_000 ? 1280 : 1920;
  return { videoBps, audioBps, longSide, fps: videoBps < 5_000_000 ? 30 : 60 };
}

/** ffmpeg's arguments: H.264 and AAC in an MP4 that starts at once. Only a
 *  local file is read, whatever the video refers to (protocol_whitelist). */
export function pressArgs(input: string, output: string, progress: string, p: PressPlan): string[] {
  const k = (n: number) => `${Math.round(n / 1000)}k`;
  return [
    "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
    "-protocol_whitelist", "file",
    "-i", input,
    "-map", "0:v:0", "-map", "0:a:0?", "-sn", "-dn", "-map_metadata", "-1",
    // Never larger than it was, even sides; the frame rate only ever goes down
    "-vf", `scale=w='if(gte(iw,ih),min(${p.longSide},iw),-2)':h='if(gte(iw,ih),-2,min(${p.longSide},ih))',scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p`,
    "-fpsmax", String(p.fps),
    "-c:v", "libx264", "-preset", "veryfast", "-profile:v", "high",
    "-b:v", k(p.videoBps), "-maxrate", k(p.videoBps * 1.25), "-bufsize", k(p.videoBps * 2),
    "-c:a", "aac", "-b:a", k(p.audioBps), "-ac", "2",
    "-movflags", "+faststart",
    "-progress", progress,
    "-f", "mp4", output
  ];
}

/** The script the container runs: ffmpeg, then its exit code in a file */
export function pressScript(dir: string, p: PressPlan): string {
  const args = pressArgs(`${dir}/in`, `${dir}/out.mp4`, `${dir}/progress`, p).map((a) => `'${a.replace(/'/g, `'\\''`)}'`);
  return `ffmpeg ${args.join(" ")} 2>${dir}/log\necho $? >${dir}/exit\n`;
}

// ---------- The object ----------

const PRESS_TRIES = 3;
/** The whole job, at most */
const PRESS_MS = 2 * 3600_000;
const POLL_MS = 10_000;
/** A result is used this long (the bucket deletes it after a day) */
const KEEP_MS = 16 * 3600_000;
const IMAGE = "cloudflare/debian-trixie";
const MIRROR = "deb.debian.org";
/** It stays this long between our calls */
const IDLE_MS = 10 * 60_000;
const DIR = "/work";
const FAILED = "The video couldn't be made smaller on our side. Approve again to retry, or use a smaller video.";

type Phase = "start" | "install" | "load" | "run" | "poll" | "store" | "done" | "failed";
interface State {
  job: PressJob;
  phase: Phase;
  began: number;
  tries: number;
  shrink: number;
  part: number;
  info?: { seconds: number; width: number; height: number };
  out?: { key: string; size: number; etag: string; width: number; height: number; seconds: number; at: number };
  error?: string;
}
/** Not worth another try: the video itself */
class PressRefused extends Error {}

interface Exec {
  stdout: ReadableStream | null;
  exitCode: Promise<number>;
  output(): Promise<{ stdout: ArrayBuffer; stderr: ArrayBuffer; exitCode: number }>;
}
interface PressContainer {
  running: boolean;
  start(o: Record<string, unknown>): void;
  destroy(): Promise<void>;
  setInactivityTimeout(ms: number): Promise<void>;
  interceptOutboundHttp(host: string, to: unknown): Promise<void>;
  exec(cmd: string[], o?: Record<string, unknown>): Promise<Exec>;
}

/** The only way out of the container: reading from Debian's mirror (apt
 *  checks its packages' signatures, so plain HTTP as Debian has it) */
export class PressMirror extends WorkerEntrypoint<Env> {
  // env.FILES: each key in its company's bucket (region-files.ts)
  constructor(ctx: ExecutionContext, env: Env) {
    super(ctx, regionEnv(env));
  }
  fetch(request: Request): Promise<Response> | Response {
    // The URL comes from the request's own Host header
    const u = new URL(request.url);
    if (u.hostname !== MIRROR || !["GET", "HEAD"].includes(request.method)) return new Response("Forbidden", { status: 403 });
    return fetch(request);
  }
}

export class VideoPress extends DurableObject<Env> {
  private store: DurableObjectStorage;
  private bindings: Env;
  private box?: PressContainer;

  constructor(ctx: DurableObjectState, env: Env) {
    // env.FILES: each key in its company's bucket (region-files.ts)
    env = regionEnv(env);
    super(ctx, env);
    firstHere();
    this.store = ctx.storage;
    this.bindings = env;
    this.box = (ctx as unknown as { container?: PressContainer }).container;
    // A restarted object has no timeout: without it the container may stop between two alarms
    const box = this.box;
    if (box?.running) void ctx.blockConcurrencyWhile(() => box.setInactivityTimeout(IDLE_MS).catch(() => {}));
  }

  private async state(): Promise<State | null> {
    return ((await this.store.get("state")) as State | undefined) ?? null;
  }

  async begin(job: PressJob): Promise<PressStatus> {
    const s = await this.state();
    const usable = s && s.phase !== "failed" && (s.phase !== "done" || Date.now() - (s.out?.at ?? 0) < KEEP_MS);
    if (!usable) {
      await this.store.put("state", { job, phase: "start", began: Date.now(), tries: 0, shrink: 1, part: 0 } satisfies State);
      await this.store.setAlarm(Date.now());
    } else if (s.phase !== "done" && (await this.store.getAlarm()) === null) await this.store.setAlarm(Date.now());
    return this.status();
  }

  async status(): Promise<PressStatus> {
    const s = await this.state();
    if (!s) return { state: "failed", error: FAILED };
    if (s.phase === "failed") return { state: "failed", error: s.error || FAILED };
    if (s.phase === "done" && s.out) {
      const { at: _at, ...out } = s.out;
      return { state: "done", ...out };
    }
    return { state: "working", part: s.part };
  }

  async alarm(): Promise<void> {
    const s = await this.state();
    if (!s) return;
    if (s.phase === "done" || s.phase === "failed") {
      // Nothing is kept once the result is gone from the bucket
      await this.store.deleteAll();
      return;
    }
    const before = s.phase;
    let wait = 0;
    try {
      if (!this.box) throw new PressRefused("Videos can't be made smaller here right now. Use a smaller video.");
      if (Date.now() - s.began > PRESS_MS) throw new PressRefused("Making the video smaller took too long. Use a smaller or shorter video.");
      // The container went away meanwhile: from the start again
      if (s.phase !== "start" && !this.box.running) throw new Error(`container gone in ${s.phase}`);
      wait = await this.step(s, this.box);
    } catch (e) {
      console.error("video press", before, String((e as Error)?.message || e).slice(0, 300));
      await this.box?.destroy().catch(() => {});
      s.tries++;
      if (e instanceof PressRefused || s.tries >= PRESS_TRIES) {
        s.phase = "failed";
        s.error = e instanceof PressRefused ? e.message : FAILED;
      } else {
        s.phase = "start";
        s.part = 0;
        wait = 5_000;
      }
    }
    await this.store.put("state", s);
    // Over (TypeScript keeps the phase from before the step)
    const over = (["done", "failed"] as Phase[]).includes(s.phase);
    if (over) await this.box?.destroy().catch(() => {});
    await this.store.setAlarm(Date.now() + (over ? KEEP_MS : wait));
  }

  /** One phase; how long to wait for the next (ms). */
  private async step(s: State, box: PressContainer): Promise<number> {
    switch (s.phase) {
      case "start":
        if (box.running) await box.destroy();
        await box.interceptOutboundHttp(MIRROR, (this.ctx as unknown as { exports: Record<string, unknown> }).exports.PressMirror);
        // The image's own command ends at once, and the container with it
        box.start({ image: IMAGE, entrypoint: ["sleep", "infinity"], enableInternet: false, instance: "standard-4" });
        await box.setInactivityTimeout(IDLE_MS);
        s.phase = "install";
        return 1_000;
      case "install":
        await this.sh(box, `mkdir -p ${DIR} && export DEBIAN_FRONTEND=noninteractive APT="-o Acquire::EnableSrvRecords=false" && apt-get $APT update -qq && apt-get $APT install -y -qq --no-install-recommends ffmpeg >/dev/null && ffmpeg -version >/dev/null`);
        s.phase = "load";
        s.part = 0.05;
        return 0;
      case "load": {
        const o = await this.bindings.FILES!.get(s.job.key, { onlyIf: { etagMatches: s.job.etag.replace(/^W\//, "").replace(/"/g, "") } });
        if (!o || !("body" in o) || !o.body) throw new PressRefused("The video changed after you approved it. Approve again.");
        const p = await box.exec(["sh", "-c", `cat > ${DIR}/in`], { stdin: o.body, stdout: "ignore", stderr: "ignore" });
        if ((await p.exitCode) !== 0) throw new Error("load failed");
        const size = Number(await this.sh(box, `wc -c < ${DIR}/in`));
        if (size !== s.job.size) throw new Error(`loaded ${size} of ${s.job.size}`);
        s.info = await this.probe(box);
        s.phase = "run";
        s.part = 0.15;
        return 0;
      }
      case "run": {
        const plan = pressPlan(s.info!.seconds, s.job.maxBytes, s.shrink);
        if (!plan) throw new PressRefused(tooLongToPress(s.info!.seconds, s.job.maxBytes));
        const script = pressScript(DIR, plan);
        const w = await box.exec(["sh", "-c", `rm -f ${DIR}/exit ${DIR}/out.mp4 ${DIR}/progress; cat > ${DIR}/run.sh`], { stdin: new Response(script).body, stdout: "ignore", stderr: "ignore" });
        if ((await w.exitCode) !== 0) throw new Error("script not written");
        // Detached: it goes on between alarms, its exit code in a file
        await this.sh(box, `setsid nohup sh ${DIR}/run.sh >/dev/null 2>&1 </dev/null &`);
        s.phase = "poll";
        return POLL_MS;
      }
      case "poll": {
        const [exit, us] = (await this.sh(box, `cat ${DIR}/exit 2>/dev/null || echo -; grep -o 'out_time_us=[0-9]*' ${DIR}/progress 2>/dev/null | tail -1 | cut -d= -f2`)).split("\n");
        if (exit === "-") {
          const done = Number(us) / 1e6 / s.info!.seconds;
          s.part = Math.max(s.part, Math.min(0.95, 0.15 + 0.8 * (done > 0 ? done : 0)));
          return POLL_MS;
        }
        if (exit !== "0") throw new PressRefused("The video couldn't be read: check that it plays, or use an MP4 with H.264.");
        const size = Number(await this.sh(box, `wc -c < ${DIR}/out.mp4`));
        if (size > s.job.maxBytes) {
          // Came out too large (a busy picture): once more, smaller
          if (s.shrink < 0.75) throw new PressRefused(tooLongToPress(s.info!.seconds, s.job.maxBytes));
          s.shrink *= 0.85;
          s.phase = "run";
          return 0;
        }
        s.phase = "store";
        return 0;
      }
      case "store": {
        const size = Number(await this.sh(box, `wc -c < ${DIR}/out.mp4`));
        const p = await box.exec(["cat", `${DIR}/out.mp4`], { stdout: "pipe", stderr: "ignore" });
        const key = `${pressPrefix(s.job.companyId)}${crypto.randomUUID()}`;
        const o = await this.bindings.FILES!.put(key, p.stdout!.pipeThrough(new FixedLengthStream(size)), { httpMetadata: { contentType: "video/mp4" } });
        const info = await this.probe(box, "out.mp4");
        s.out = { key, size, etag: o!.httpEtag, ...info, at: Date.now() };
        s.part = 1;
        s.phase = "done";
        return 0;
      }
    }
    return 0;
  }

  /** The video's length and size as shown (a turned phone video is portrait) */
  private async probe(box: PressContainer, file = "in"): Promise<{ seconds: number; width: number; height: number }> {
    let j: any = null;
    try {
      j = JSON.parse(await this.sh(box, `ffprobe -v error -protocol_whitelist file -select_streams v:0 -show_entries stream=width,height:stream_side_data=rotation:format=duration -of json ${DIR}/${file}`));
    } catch {}
    const v = j?.streams?.[0];
    const seconds = Number(j?.format?.duration);
    if (!(seconds > 0) || !(v?.width > 0) || !(v?.height > 0)) throw new PressRefused("The video couldn't be read: check that it plays, or use an MP4 with H.264.");
    const turned = Math.abs(Number(v.side_data_list?.find((d: any) => d.rotation !== undefined)?.rotation) || 0) % 180 === 90;
    return { seconds, width: turned ? v.height : v.width, height: turned ? v.width : v.height };
  }

  /** One shell command in the container: what it printed; throws when it fails */
  private async sh(box: PressContainer, cmd: string): Promise<string> {
    const p = await box.exec(["sh", "-c", cmd], { stdout: "pipe", stderr: "pipe" });
    const r = await p.output();
    const text = (b: ArrayBuffer) => new TextDecoder().decode(b).trim();
    if (r.exitCode !== 0) throw new Error(`exit ${r.exitCode}: ${text(r.stderr).slice(-200)}`);
    return text(r.stdout);
  }
}

export const tooLongToPress = (seconds: number, maxBytes: number) =>
  `The video is ${Math.round(seconds / 60)} minutes: too long to fit in ${Math.round(maxBytes / 1e6)} MB and still look good. Use a shorter video.`;
