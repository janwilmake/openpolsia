// Checks for the video compressor (src/capabilities/social/video-press.ts):
// node scripts/check.mjs social. The quality it picks per length, then the
// real object with its real commands: the container is this machine's shell
// in a folder of its own, with this machine's ffmpeg (without one that part
// is skipped, and said). Not checked here: Cloudflare's container itself,
// and that Debian's ffmpeg installs in it.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { PressMirror, VideoPress, pressPlan } from "../src/capabilities/social/video-press";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 12).join("\n  "));
  }
}

await test("the quality fits the size at any length, down to a floor: 10 minutes in 500 MB is full HD, 20 minutes 720p, a too long one is refused", () => {
  for (const [seconds, max] of [[600, 500e6], [1200, 500e6], [1800, 500e6], [600, 300e6], [300, 20e6], [60, 20e6]]) {
    const p = pressPlan(seconds, max)!;
    assert.ok(((p.videoBps + p.audioBps) * seconds) / 8 < max * 0.95, `${seconds} s in ${max}`);
  }
  assert.equal(pressPlan(600, 500e6)!.longSide, 1920);
  assert.equal(pressPlan(1200, 500e6)!.longSide, 1280);
  assert.equal(pressPlan(3600, 20e6), null);
  assert.equal(pressPlan(0, 20e6), null);
});

if (spawnSync("ffmpeg", ["-version"]).status !== 0) {
  console.log("skip the compressor's own run: no ffmpeg on this machine");
} else {
  const root = mkdtempSync(join(tmpdir(), "video-press-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const tool = (name: string, body: string) => {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  };
  tool("apt-get", "#!/bin/sh\nexit 0\n");
  tool("setsid", '#!/bin/sh\nexec "$@"\n');
  // What ffprobe answers, read from ffmpeg's own report
  tool("ffprobe", `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const t = String(spawnSync("ffmpeg", ["-hide_banner", "-i", process.argv.at(-1)]).stderr);
const d = t.match(/Duration: (\\d+):(\\d+):([\\d.]+)/), v = t.match(/Video:.*? (\\d{2,5})x(\\d{2,5})/), r = t.match(/rotation of (-?[\\d.]+)/);
if (!d || !v) process.exit(1);
console.log(JSON.stringify({ streams: [{ width: +v[1], height: +v[2], ...(r ? { side_data_list: [{ rotation: +r[1] }] } : {}) }], format: { duration: String(d[1] * 3600 + d[2] * 60 + +d[3]) } }));
`);
  const envPath = { ...process.env, PATH: `${bin}:${process.env.PATH}` };

  class Fixed extends TransformStream {
    constructor(size: number) {
      let n = 0;
      super({ transform: (c: Uint8Array, o) => ((n += c.byteLength), o.enqueue(c)), flush: () => void assert.equal(n, size) });
    }
  }
  (globalThis as any).FixedLengthStream ??= Fixed;

  const bucket = new Map<string, { bytes: Uint8Array; etag: string }>();
  let boxes = 0;
  /** One object with its storage and container; dir: the container's /work */
  function make() {
    const kv = new Map<string, any>();
    let alarm: number | null = null;
    let dir = "";
    const started: any[] = [];
    const ways: unknown[] = [];
    const box = {
      running: false,
      start(o: any) {
        started.push(o);
        dir = join(root, `box${++boxes}`);
        box.running = true;
      },
      destroy: async () => void (box.running = false),
      setInactivityTimeout: async () => void box.timeouts++,
      timeouts: 0,
      interceptOutboundHttp: async (host: string, to: unknown) => void ways.push([host, to]),
      exec: async (cmd: string[], o: any = {}) => {
        const [file, ...args] = cmd.map((c) => c.replaceAll("/work", dir));
        const p = spawn(file, args, { env: envPath, stdio: [o.stdin ? "pipe" : "ignore", "pipe", "pipe"] });
        const exitCode = new Promise<number>((r) => p.on("close", (c) => r(c ?? 1)));
        const all = (s: Readable) => new Promise<ArrayBuffer>((r) => {
          const l: Buffer[] = [];
          s.on("data", (b) => l.push(b)).on("end", () => r(new Uint8Array(Buffer.concat(l)).buffer));
        });
        if (o.stdin) {
          let bytes = Buffer.from(await new Response(o.stdin).arrayBuffer());
          if (args.join(" ").includes("run.sh")) bytes = Buffer.from(String(bytes).replaceAll("/work", dir));
          p.stdin!.end(bytes);
        }
        if (o.stderr === "ignore") p.stderr!.resume();
        if (o.stdout === "ignore") p.stdout!.resume();
        return { stdout: o.stdout === "pipe" && o.stderr === "ignore" ? Readable.toWeb(p.stdout!) : null, exitCode, output: async () => {
          const [stdout, stderr, code] = await Promise.all([all(p.stdout!), all(p.stderr!), exitCode]);
          return { stdout, stderr, exitCode: code };
        } };
      }
    };
    const storage = { get: async (k: string) => structuredClone(kv.get(k)), put: async (k: string, v: any) => void kv.set(k, structuredClone(v)), deleteAll: async () => kv.clear(), getAlarm: async () => alarm, setAlarm: async (t: number) => void (alarm = t) };
    const FILES = {
      get: async (k: string, o: any) => {
        const f = bucket.get(k);
        return f && { ...(f.etag === o?.onlyIf?.etagMatches ? { body: new Response(f.bytes as any).body } : {}) };
      },
      put: async (k: string, body: ReadableStream) => {
        bucket.set(k, { bytes: new Uint8Array(await new Response(body).arrayBuffer()), etag: "out" });
        return { httpEtag: '"out"' };
      }
    };
    const press: any = new (VideoPress as any)({ storage, container: box, exports: { PressMirror: "mirror" } }, { FILES });
    const run = async (each?: () => void) => {
      for (let i = 0; i < 600; i++) {
        const s = await press.status();
        if (s.state !== "working") return s;
        each?.();
        await press.alarm();
        if (kv.get("state").phase === "poll") await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error("never done");
    };
    return { press, run, box, kv, started, ways };
  }
  const make_ = (name: string, args: string[]) => {
    const out = join(root, name);
    execFileSync("ffmpeg", ["-nostdin", "-loglevel", "error", "-y", ...args, out]);
    const bytes = new Uint8Array(readFileSync(out));
    bucket.set(name, { bytes, etag: "v1" });
    return bytes.length;
  };
  const shape = (bytes: Uint8Array) => {
    const f = join(root, "check.mp4");
    writeFileSync(f, bytes);
    return String(spawnSync("ffmpeg", ["-hide_banner", "-i", f]).stderr);
  };
  const size = make_("phone.mov", ["-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=60:d=8", "-f", "lavfi", "-i", "sine=d=8", "-c:v", "libx264", "-preset", "ultrafast", "-b:v", "20M", "-c:a", "aac"]);
  const job = { companyId: "c1", key: "phone.mov", etag: '"v1"', size, maxBytes: 3_000_000 };

  await test("a video comes out under the size, as long as it was, H.264 and AAC, starting at once; in the company's folder that empties itself", async () => {
    const { press, run, box, started, ways } = make();
    assert.equal((await press.begin(job)).state, "working");
    const r = await run();
    assert.equal(r.state, "done", JSON.stringify(r));
    assert.match(r.key, /^mcp-large\/c1\/press\//);
    const out = bucket.get(r.key)!.bytes;
    assert.ok(size > 2 * job.maxBytes && out.length <= job.maxBytes && out.length === r.size, `${size} -> ${out.length}`);
    assert.ok(Math.abs(r.seconds - 8) < 0.2, `${r.seconds} s`);
    assert.match(shape(out), /Video: h264[\s\S]*Audio: aac/);
    const text = Buffer.from(out).toString("latin1");
    assert.ok(text.indexOf("moov") < text.indexOf("mdat"));
    assert.equal(box.running, false, "the container is stopped");
    assert.deepEqual(started.map((s) => s.image), ["cloudflare/debian-trixie"]);
    // The image's own command (node) ends at once: ours stays. No internet but Debian's mirror
    assert.deepEqual([started[0].entrypoint, started[0].enableInternet, ways], [["sleep", "infinity"], false, [["deb.debian.org", "mirror"]]]);
    assert.deepEqual(await press.begin(job), r, "asked again: the same result, not made twice");
    assert.equal(started.length, 1);
  });

  await test("a restarted object (a deploy) sets its running container's timeout again; the way out reads Debian's mirror and nothing else", async () => {
    let set = 0;
    new (VideoPress as any)({ storage: {}, blockConcurrencyWhile: (f: any) => f(), container: { running: true, setInactivityTimeout: async () => void set++ } }, {});
    assert.equal(set, 1);
    const was = globalThis.fetch;
    globalThis.fetch = (async () => new Response("ok")) as any;
    try {
      const m: any = new (PressMirror as any)({}, {});
      const status = async (u: string, method = "GET") => (await m.fetch(new Request(u, { method }))).status;
      assert.deepEqual([await status("http://deb.debian.org/debian/x"), await status("http://example.com/x"), await status("http://deb.debian.org/x", "POST")], [200, 403, 403]);
    } finally {
      globalThis.fetch = was;
    }
  });

  await test("a container that goes away: started again, and done; one that always does: failed after 3 tries, with a line for the founder", async () => {
    const a = make();
    await a.press.begin(job);
    let once = true;
    const r = await a.run(() => {
      if (once && a.kv.get("state").phase === "poll") {
        once = false;
        a.box.running = false;
      }
    });
    assert.equal(r.state, "done");
    assert.equal(a.started.length, 2);
    const b = make();
    await b.press.begin(job);
    const gone = await b.run(() => void (b.kv.get("state").phase === "install" && (b.box.running = false)));
    assert.match(gone.error, /couldn't be made smaller on our side/);
    assert.equal(b.started.length, 3);
  });

  await test("not a video, or a file replaced meanwhile: refused at once, in words the founder can use", async () => {
    bucket.set("text.mp4", { bytes: new TextEncoder().encode("hello"), etag: "v1" });
    const a = make();
    await a.press.begin({ ...job, key: "text.mp4", size: 5 });
    assert.match((await a.run()).error, /couldn't be read/);
    assert.equal(a.started.length, 1);
    const b = make();
    await b.press.begin({ ...job, etag: '"v0"' });
    assert.match((await b.run()).error, /changed after you approved it/);
  });
  rmSync(root, { recursive: true, force: true });
}

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
