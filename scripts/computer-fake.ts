// The cloud computer (src/capabilities/computer) without Cloudflare: its
// container is this machine's shell in a temp folder ("/work" and the control
// folder are rewritten to it), its objects run on SQLite, R2 is a Map.
// Shared by computer-test.ts and the app's own tests (ComputerPlease).
// Debian's tools this machine lacks are small stand-ins (setsid, timeout,
// ffprobe). Not proven here: Cloudflare's containers themselves (start time,
// snapshots, the network filter's certificate, apt).
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DatabaseSync } from "node:sqlite";
import { fakeStorage } from "./app-fakes";
import { AppComputer, Computer } from "../src/capabilities/computer/computer";
import { COMPUTER_COMPANY, setComputerMayOpen } from "../src/capabilities/computer/computer-work";
import { CTL } from "../src/capabilities/computer/computer-rules";

export const ROOT = process.env.OP_ROOT || process.cwd();
export const root = mkdtempSync(join(tmpdir(), "computer-"));
const bin = join(root, "bin");
mkdirSync(bin);
const tool = (name: string, text: string) => existsSync(join("/usr/bin", name)) || writeFileSync(join(bin, name), text, { mode: 0o755 });
// Debian's sh is dash: the Mac's takes things dash refuses (kill -TERM -- -5)
if (existsSync("/bin/dash")) symlinkSync("/bin/dash", join(bin, "sh"));
// (CI has no ffmpeg: a start only asks whether it is there)
if (!(process.env.PATH ?? "").split(":").some((d) => existsSync(join(d, "ffmpeg")))) tool("ffmpeg", "#!/bin/sh\nexit 0\n");
// Debian's stat -c %a and readlink -f (which takes a last part that isn't there), on a Mac
if (process.platform === "darwin") {
  writeFileSync(join(bin, "stat"), `#!/bin/sh\nexec /usr/bin/stat -f %Lp "$3"\n`, { mode: 0o755 });
  const link = `import os, sys
p = sys.argv[2]
for _ in range(40):
    d = os.path.realpath(os.path.dirname(p))
    if not os.path.isdir(d): sys.exit(1)
    p = os.path.join(d, os.path.basename(p))
    if not os.path.islink(p): print(p); sys.exit(0)
    p = os.path.join(d, os.readlink(p))
sys.exit(1)
`;
  writeFileSync(join(bin, "readlink"), `#!/usr/bin/env python3\n${link}`, { mode: 0o755 });
}
tool("setsid", `#!/usr/bin/perl\nuse POSIX;\nif (my $p = fork) { waitpid($p, 0) if 0; exit 0 }\nPOSIX::setsid();\nexec @ARGV or exit 127;\n`);
tool("timeout", `#!/usr/bin/perl\nmy $t = shift;\nalarm $t;\nexec @ARGV or exit 127;\n`);
tool(
  "ffprobe",
  `#!/usr/bin/env node
const t = String(require("child_process").spawnSync("ffmpeg", ["-hide_banner", "-i", process.argv.at(-1)]).stderr);
const d = t.match(/Duration: (?:N\\/A|(\\d+):(\\d+):([\\d.]+))/), v = t.match(/Video: (\\w+).*? (\\d{2,5})x(\\d{2,5})/), r = t.match(/rotation of (-?[\\d.]+)/), f = t.match(/([\\d.]+) fps/), a = t.match(/Audio: (\\w+)/);
if (!d) { console.error(t.trim().split("\\n").at(-1)); process.exit(1); }
const c = (t.match(/Video: .*?\\([^)]*?\\/[^)]*?\\/([\\w-]+)/) || [])[1];
const streams = [...(v ? [{ codec_type: "video", codec_name: v[1], width: +v[2], height: +v[3], ...(f ? { r_frame_rate: f[1] + "/1" } : {}), ...(c ? { color_transfer: c } : {}), ...(r ? { side_data_list: [{ rotation: +r[1] }] } : {}) }] : []), ...(a ? [{ codec_type: "audio", codec_name: a[1] }] : [])];
const format = { duration: d[1] ? String(d[1] * 3600 + d[2] * 60 + +d[3]) : "N/A" };
const arg = (n) => { const i = process.argv.indexOf(n); return i < 0 ? "" : process.argv[i + 1]; };
if (!arg("-of").startsWith("csv")) console.log(JSON.stringify({ streams, format }));
else {
  // (the values asked for, a line per stream)
  const [what, keys] = arg("-show_entries").split(":")[0].split("="), of = arg("-select_streams")[0];
  for (const x of what === "format" ? [format] : streams.filter((x) => !of || x.codec_type[0] === of)) console.log(keys.split(",").map((k) => x[k] ?? "unknown").join(","));
}
`
);

class Fixed extends TransformStream {
  constructor(size: number) {
    let n = 0;
    super({
      transform: (c: Uint8Array, o) => ((n += c.byteLength), o.enqueue(c)),
      flush: () => {
        if (n !== size) throw new Error(`FixedLengthStream: ${n} of ${size}`);
      }
    });
  }
}
(globalThis as any).FixedLengthStream ??= Fixed;

/** Stands in for faster-whisper, next to `words`: each piece of sound between
 *  silences is a line of heard.json, its words spread over it. ["pitch"]: each
 *  tone is a word, "n" and its number (200 Hz and 10 more for each), so what
 *  is lost, cut or heard twice shows; with a file "stop" it dies at its third piece,
 *  with a file "early" each begins up to 0.5 s early, as the real one after a silence;
 *  "tail" in it: 0.15 s before the end of the word before it; "comma": the pause
 *  counts with the word before it, and a bit of the next one */
const HEARS = `import json, os, sys
from types import SimpleNamespace as N
import numpy as np
calls = 0
class WhisperModel:
    def __init__(self, *a, **k): pass
    def transcribe(self, x, language=None, **k):
        global calls
        calls += 1
        lines = json.load(open(os.path.join(os.path.dirname(__file__), "heard.json")))
        pitch = lines == ["pitch"]
        if pitch and calls == 3 and os.path.exists("stop"): os.kill(os.getpid(), 9)
        loud = np.flatnonzero(np.abs(x) > 0.05)
        cuts = np.flatnonzero(np.diff(loud) > 16000 * (0.04 if pitch else 0.5))
        spoken = [(a / 16000, b / 16000) for a, b in zip(loud[np.r_[0, cuts + 1]], loud[np.r_[cuts, len(loud) - 1]])] if len(loud) else []
        out = []
        if pitch:
            for a, b in spoken:
                t = x[int(a * 16000):int(b * 16000)]
                n = round((np.count_nonzero(np.diff(np.signbit(t))) / 2 / max(b - a, 0.001) - 200) / 10)
                w = N(word=" n%d" % n if b - a > 0.25 else " half", start=a, end=b)
                early = open("early").read() if os.path.exists("early") else None
                last = out[-1].words[0] if out else None
                if early == "tail" and last: w.start = last.end = last.end - 0.15
                elif early == "comma" and last: last.end, last.word = a + 0.1, last.word + ","
                elif early is not None: w.start = max(a - 0.5, last.end if last else 0)
                out.append(N(text=w.word, words=[w]))
        for (a, b), line in zip(spoken, [] if pitch else lines):
            w = line.split(" ")
            out.append(N(text=line, words=[N(word=" " + x, start=a + (b - a) * k / len(w), end=a + (b - a) * (k + 1) / len(w)) for k, x in enumerate(w)]))
        return out, N(language=language or "en")
`;
let boxes = 0;
export interface FakeBox {
  running: boolean;
  dir: string;
  started: any[];
  ways: unknown[];
  /** The computer is gone, as when its host fails: nothing is told */
  crash(): void;
  /** Real files of its /work */
  path(p: string): string;
  /** "snapshot": a start from a snapshot fails; "start": every start fails */
  broken: "" | "snapshot" | "start";
  snapshots: number;
  /** What the speech model hears, a line for each piece of sound; null: it fails */
  lines: string[] | null;
  [k: string]: any;
}
export function fakeBox(mount?: string): FakeBox {
  const pids = new Set<number>();
  const box: FakeBox = {
    running: false,
    dir: "",
    started: [],
    ways: [],
    broken: "",
    snapshots: 0,
    lines: [],
    start(o: any) {
      box.started.push(o);
      box.dir = join(mount || root, `box${++boxes}`);
      mkdirSync(join(box.dir, "work"), { recursive: true });
      mkdirSync(join(box.dir, "ctl"), { recursive: true });
      box.running = true;
    },
    path: (p) => join(box.dir, "work", p),
    crash() {
      box.running = false;
      const ctl = join(box.dir, "ctl");
      for (const f of existsSync(ctl) ? readdirSync(ctl) : [])
        if (f.endsWith(".pid"))
          try {
            process.kill(-Number(readFileSync(join(ctl, f), "utf8")), "SIGKILL");
          } catch {}
      for (const p of pids)
        try {
          process.kill(p, "SIGKILL");
        } catch {}
    },
    destroy: async () => box.crash(),
    setInactivityTimeout: async () => {},
    interceptAllOutboundHttp: async (to: unknown) => void box.ways.push(["http", to]),
    interceptOutboundHttps: async (host: string, to: unknown) => void box.ways.push([host, to]),
    snapshotContainer: async () => ({ id: `snap${++box.snapshots}`, size: 1 }),
    exec: async (cmd: string[], o: any = {}) => {
      if (!box.running) throw new Error("container is not running");
      if (box.broken === "start" || (box.broken === "snapshot" && box.started.at(-1).containerSnapshot)) throw new Error("could not start");
      const here = (s: string) => s.replaceAll(CTL, join(box.dir, "ctl")).replaceAll("/work", join(box.dir, "work"));
      // Installing and trusting is Debian's: skipped
      if (/apt-get|update-ca-certificates/.test(cmd.join(" "))) cmd = ["sh", "-c", `mkdir -p /work/.jobs ${CTL}`];
      const own = join(box.dir, "ctl", "bin");
      if (/setsid nohup/.test(cmd.join(" ")) && existsSync(own)) {
        // (the real one is 1.7 GB: the image's own test uses it)
        writeFileSync(join(own, "install.sh"), box.lines ? "exit 0" : "echo no network >&2; exit 1");
        writeFileSync(join(own, "faster_whisper.py"), HEARS);
        writeFileSync(join(own, "heard.json"), JSON.stringify(box.lines ?? []));
      }
      const [file, ...args] = cmd.map(here);
      const p = spawn(file, args, { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...o.env, HOME: process.env.HOME }, stdio: [o.stdin ? "pipe" : "ignore", "pipe", "pipe"] });
      if (p.pid) pids.add(p.pid);
      // (as exec's signal: the process is killed)
      o.signal?.addEventListener("abort", () => p.kill("SIGKILL"), { once: true });
      const exitCode = new Promise<number>((r) => p.on("close", (c) => (pids.delete(p.pid!), r(c ?? 1))));
      const all = (s: Readable) =>
        new Promise<ArrayBuffer>((r) => {
          const l: Buffer[] = [];
          s.on("data", (b) => l.push(b)).on("end", () => r(new Uint8Array(Buffer.concat(l)).buffer));
        });
      if (o.stdin) {
        p.stdin!.on("error", () => {});
        // Our own scripts name the container's folders; a file's bytes stay as they are
        if (/\/ctl\/[^ ]+\.(sh|py)/.test(args.join(" "))) p.stdin!.end(here(await new Response(o.stdin).text()));
        else void pipeline(Readable.fromWeb(o.stdin), p.stdin!).catch(() => p.kill());
      }
      if (o.stderr === "ignore") p.stderr!.resume();
      if (o.stdout === "ignore") p.stdout!.resume();
      return {
        // (made when it is asked for: output() reads the same pipe)
        get stdout() {
          return o.stdout === "pipe" ? (Readable.toWeb(p.stdout!) as any) : null;
        },
        exitCode,
        // (stdout was handed out as a stream too: read here only when it wasn't taken)
        output: async () => {
          const [stdout, stderr, code] = await Promise.all([all(p.stdout!), o.stderr === "ignore" ? new ArrayBuffer(0) : all(p.stderr!), exitCode]);
          return { stdout, stderr, exitCode: code };
        }
      };
    }
  };
  return box;
}

/** R2 on this disk: large files don't sit in memory */
export function fakeBucket() {
  const dir = mkdtempSync(join(root, "r2-"));
  const at = new Map<string, string>();
  let n = 0;
  return {
    keys: () => [...at.keys()],
    get: async (k: string, o?: any) => {
      const f = at.get(k);
      if (!f) return null;
      const r = o?.range;
      return { body: Readable.toWeb(createReadStream(f, r ? { start: r.offset, end: r.offset + r.length - 1 } : {})), size: statSync(f).size };
    },
    put: async (k: string, body: any, o?: any) => {
      const f = join(dir, String(++n));
      if (body instanceof ReadableStream) await pipeline(Readable.fromWeb(body as any), createWriteStream(f));
      else writeFileSync(f, body);
      // (as R2: another checksum, not stored)
      if (o?.sha256 && createHash("sha256").update(readFileSync(f)).digest("hex") !== o.sha256) throw new Error("put: The SHA-256 checksum you specified did not match");
      at.set(k, f);
      return { httpEtag: `"${n}"` };
    },
    delete: async (k: string | string[]) => void [k].flat().forEach((x) => at.delete(x))
  };
}

export function d1(db: DatabaseSync): D1Database {
  const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a);
  const stmt = (q: string, args: any[] = []): any => {
    const exec = () => {
      const p = db.prepare(q);
      if (/^\s*(UPDATE|INSERT|DELETE)/i.test(q) && !/\bRETURNING\b/i.test(q)) return { success: true, results: [], meta: { changes: Number(p.run(...args).changes) } };
      return { success: true, results: (p.all(...args) as any[]).map((r) => ({ ...r })), meta: { changes: 0 } };
    };
    return { bind: (...a: unknown[]) => stmt(q, a.map(conv)), first: async () => exec().results[0] ?? null, all: async () => exec(), run: async () => exec(), _exec: exec };
  };
  return { prepare: (q: string) => stmt(q), batch: async (list: any[]) => list.map((x) => x._exec()) } as unknown as D1Database;
}

// (its state once it is open; what is closed is tested by its own tests)
setComputerMayOpen(true);
/** The app's company, ComputerPlease */
export const SELLER = COMPUTER_COMPANY;
/** Our own companies ComputerPlease (the seller) and side; Sam's shop and Kim's cafe */
export function computerWorld(extra: Record<string, unknown> = {}, mount?: string) {
  const main = new DatabaseSync(":memory:");
  for (const f of readdirSync(join(ROOT, "migrations")).filter((f) => f.endsWith(".sql")).sort()) main.exec(readFileSync(join(ROOT, "migrations", f), "utf8"));
  for (const [id, mail] of [["u_jan", "admin@example.com"], ["u_sam", "sam@example.com"], ["u_kim", "kim@example.com"]]) main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, 'x', 'x')`).run(id, id, mail);
  for (const [id, user] of [[SELLER, "u_jan"], ["side", "u_jan"], ["shop", "u_sam"], ["cafe", "u_kim"]]) main.prepare(`INSERT INTO company (id, user_id, name, slug, method, created_at) VALUES (?, ?, ?, ?, 'x', 'x')`).run(id, user, id === SELLER ? "ComputerPlease" : id, id === SELLER ? "computerplease" : id);
  const FILES = fakeBucket();
  const objects = new Map<string, { o: any; box: FakeBox; storage: any }>();
  const env: any = { DB: d1(main), ADMIN_EMAILS: "admin@example.com", FILES, BETTER_AUTH_SECRET: "test-secret-for-the-computer-0123456789", ...extra };
  const hex = (name: string) => Buffer.from(name).toString("hex").padEnd(64, "0").slice(-64);
  const make = (name: string, storage: any, box: FakeBox) => {
    const ctx = { storage, container: box, id: { toString: () => hex(name) }, exports: { ComputerWay: (o: any) => o.props }, waitUntil: (p: Promise<unknown>) => void p.catch(() => {}), blockConcurrencyWhile: (f: any) => f() };
    return new (Computer as any)(ctx, env);
  };
  const ns: any = {
    idFromName: (n: string) => ({ name: n }),
    idFromString: (h: string) => {
      const name = [...objects.keys()].find((n) => hex(n) === h);
      if (!name) throw new Error("not an id of this namespace");
      return { name };
    },
    get: ({ name }: { name: string }) => {
      if (!objects.has(name)) {
        const storage: any = fakeStorage();
        const box = fakeBox(mount);
        objects.set(name, { o: make(name, storage, box), box, storage });
      }
      return objects.get(name)!.o;
    },
    jurisdiction: () => ns
  };
  env.COMPUTERS = ns;
  const of = (company: string) => {
    const name = `${SELLER}:computer:production:${company}`;
    ns.get({ name });
    const x = objects.get(name)!;
    return {
      ...x,
      /** A new instance on the same storage and container, as after a deploy */
      restart: () => (objects.get(name)!.o = make(name, x.storage, x.box)),
      now: () => objects.get(name)!.o,
      q: (sql: string, ...a: any[]) => (x.storage.db.prepare(sql).all(...a) as any[]).map((r) => ({ ...r }))
    };
  };
  const binding = (o: { app?: string; company?: string; access?: "owner" | "open" } = {}): any =>
    // (the tests' WorkerEntrypoint is empty: what the runtime's sets)
    Object.assign(new (AppComputer as any)({}, env), { env, ctx: { props: { companyId: o.company ?? SELLER, app: o.app ?? "computer", env: "production", access: o.access ?? "open" } } });
  /** Runs the alarms that are due (as Cloudflare does), until stopped */
  let on = true;
  const busy = new Set<string>();
  const loop = (async () => {
    while (on) {
      for (const [name, x] of objects) {
        const at = await x.storage.getAlarm();
        if (at === null || at > Date.now() || busy.has(name)) continue;
        busy.add(name);
        await x.storage.deleteAlarm?.();
        void objects.get(name)!.o.alarm().finally(() => busy.delete(name));
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  })();
  const stop = async () => {
    on = false;
    await loop;
    for (const x of objects.values()) x.box.crash();
  };
  return { env, main, FILES, objects, of, binding, stop };
}

/** The clock, moved: Date.now() from here on is this much later */
let shift = 0;
const real = Date.now;
Date.now = () => real() + shift;
export const later = (ms: number) => void (shift += ms);
