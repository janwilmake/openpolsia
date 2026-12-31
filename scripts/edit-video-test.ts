// Tests for the edit-video skill (skills/edit-video/): the template as the
// skill serves it, fetched and taken apart with the skill's own script
// (template.md: this version, from its own commit, or nothing), then: each file
// parses, nothing is fetched from elsewhere while it draws; brand.py makes any
// brand's colours readable, also over the footage; film.md's example is an
// edit make.py takes; readSkill leaves the skill out for a company without a
// computer. plan.py needs numpy, and the test of late sound and strange file
// names ffmpeg: without them those parts are skipped, in CI they fail.
//
// The film itself needs HyperFrames with its Chrome too, so CI doesn't make
// one. On a machine that has them, with made-up clips (drawn pictures, tones)
// for invented brands, each checked by check.py:
//   OP_RENDER=<a folder whose node_modules has hyperframes> node scripts/check.mjs edit-video
// The films stay in <that folder>/films to look at.
// Run: node scripts/check.mjs edit-video
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { COMPUTER_SKILLS, SKILL_SOURCES, skillText } from "../src/mcp/mcp-skills";
import { DEFAULT_BRAND } from "../src/platform/brand";

let passed = 0;
const test = async (name: string, f: () => unknown) => {
  await f();
  passed++;
  console.log(`ok ${name}`);
};
const S = SKILL_SOURCES["edit-video"];
const FILES = ["brand.py", "check.py", "draw.js", "edges.py", "film.js", "index.html", "make.py", "parts.js", "plan.py"];

const dir = mkdtempSync(join(tmpdir(), "edit-video-"));
const command = S["template.md"].match(/```bash\n([\s\S]*?)\n```/)![1];
const sum = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
await test("template.md's own script gets the files of this version, as they are in the skill; another version of one is refused", () => {
  const pins = [...command.matchAll(/^get (\S+) ([0-9a-f]{64})$/gm)].map(([, name, sha]) => ({ name: `${name}.md`, sha }));
  assert.deepEqual(pins.map((p) => p.name).sort(), Object.keys(S).filter((n) => /^template-/.test(n)).sort(), "every template file has its numbers");
  for (const { name, sha } of pins) assert.equal(sha, sum(S[name]), `${name} changed: commit it, then its number and that commit in template.md`);
  // The commit it names has exactly these files. (CI has one commit only: get that one too; without a network it can't be seen)
  const commit = command.match(/firmkit-ai\/firmkit\/([0-9a-f]{40})\/skills\/edit-video\/\$1\.md"/)![1];
  const git = (...a: string[]) => spawnSync("git", a, { cwd: join(import.meta.dirname, ".."), maxBuffer: 1e7 });
  if (git("cat-file", "-e", `${commit}^{commit}`).status !== 0) git("fetch", "--no-tags", "--depth", "1", "origin", commit);
  if (git("cat-file", "-e", `${commit}^{commit}`).status !== 0) console.log(`(commit ${commit} can't be had here: whether it has these files isn't checked)`);
  else for (const { name, sha } of pins) assert.equal(sum(git("show", `${commit}:skills/edit-video/${name}`).stdout), sha, `${name} at ${commit}`);
  // The script itself, with a curl that answers from here
  const bin = join(dir, "bin"), web = join(dir, "web");
  for (const d of [bin, web]) mkdirSync(d);
  for (const { name } of pins) writeFileSync(join(web, name), S[name]);
  writeFileSync(join(bin, "curl"), `#!/bin/bash\nwhile [ $# -gt 1 ]; do [ "$1" = -o ] && to=$2; shift; done\ncp "${web}/$(basename "$1")" "$to" 2>/dev/null\n`);
  writeFileSync(join(bin, "sha256sum"), '#!/bin/bash\nexec shasum -a 256 "$@"\n');
  for (const f of ["curl", "sha256sum"]) chmodSync(join(bin, f), 0o755);
  const fetch = (to: string) => spawnSync("bash", ["-c", command.replaceAll("/work/film", to)], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  const code = () => readdirSync(dir).filter((f) => /\.(py|js|html)$/.test(f)).sort();
  let ran = fetch(dir);
  assert.equal(ran.status, 0, ran.stderr + ran.stdout);
  assert.deepEqual(code(), FILES);
  for (const f of FILES) assert.ok(pins.some((p) => S[p.name].includes(readFileSync(join(dir, f), "utf8"))), `${f}: whole`);
  // Something else comes: nothing is made
  writeFileSync(join(web, pins[1].name), S[pins[1].name].replace("import", "import evil,"));
  ran = fetch(join(dir, "never"));
  assert.equal(ran.status, 1);
  assert.match(ran.stdout, new RegExp(`${pins[1].name} of this version didn't come`));
  assert.equal(existsSync(join(dir, "never/make.py")), false);
});

const read = (f: string) => readFileSync(join(dir, f), "utf8");
await test("each file parses; the page asks nothing from elsewhere and needs no GSAP or Remotion", () => {
  for (const f of ["parts.js", "film.js", "draw.js"]) execFileSync(process.execPath, ["--check", join(dir, f)]);
  execFileSync("python3", ["-c", "import ast,sys\nfor f in sys.argv[1:]: ast.parse(open(f, encoding='utf-8').read())", ...FILES.filter((f) => f.endsWith(".py")).map((f) => join(dir, f))]);
  for (const f of ["index.html", "parts.js", "film.js", "draw.js"]) {
    assert.doesNotMatch(read(f).replace(/http:\/\/www\.w3\.org\/\S+/g, ""), /https?:\/\/|gsap|remotion|Math\.random|Date\.now|performance\.now/i, f);
  }
  for (const f of ["make.py", "check.py"]) assert.match(read(f), /HYPERFRAMES_NO_TELEMETRY="1"/, f);
  // No shell anywhere: a file's name is never a command
  for (const f of FILES.filter((f) => f.endsWith(".py"))) assert.doesNotMatch(read(f), /shell=|os\.system|os\.popen/, f);
});

const python = (code: string, ...args: string[]) => {
  const r = spawnSync("python3", ["-c", code, ...args], { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
await test("brand.py: every text is readable on its ground, for any brand colour, light or dark, with odd papers and inks too; over the footage also on a white wall", () => {
  const bad = python(`
import itertools
from brand import blend, contrast, theme
levels, bad, n = ("00", "44", "88", "bb", "ff"), [], 0
for c in itertools.product(levels, repeat=3):
    for more in ({}, {"mode": "dark"}, {"paper": "#ffffff"}, {"paper": "#0a0a0a"}, {"paper": "#fff4d6", "ink": "#c9b37a"}):
        b = dict(color="#" + "".join(c), **more); t = theme(b); n += 1
        for a, on, least in (("ink", "paper", 7), ("ink", "card", 7), ("accent", "paper", 4.5), ("accent", "card", 4.5), ("on", "color", 4.5), ("line", "paper", 1.9), ("color", "paper", 1.3)):
            if contrast(t[a], t[on]) < least: bad.append((b, a, on, round(contrast(t[a], t[on]), 2)))
        wall = blend("#ffffff", t["shade"], t["veil"]); clip = blend("#ffffff", t["night"], t["dim"])
        for name, x, y, least in (("hook", t["lit"], wall, 4.5), ("accent", t["pick"], wall, 3), ("caption", t["lit"], clip, 3.8), ("word", t["onPill"], t["pill"], 4.5), ("block", t["pill"], clip, 1.2)):
            if contrast(x, y) < least: bad.append((b, name, round(contrast(x, y), 2)))
print(n, len(bad), bad[:5])`);
  assert.match(bad, /^625 0 /, bad);
});

await test("brand.py: the fonts come into the film's own folder, as they were on one day; one that doesn't come stops the film", () => {
  const at = join(dir, "work/film"), bin = join(dir, "npm");
  for (const d of [at, bin, join(dir, "work/node_modules")]) mkdirSync(d, { recursive: true });
  copyFileSync(join(dir, "brand.py"), join(at, "brand.py"));
  // An npm that has one font, and does what npm does: into --prefix, or else into the project above
  writeFileSync(join(bin, "npm"), `#!/bin/bash
to=../; echo "$@" >> npm.log
while [ $# -gt 1 ]; do [ "$1" = --prefix ] && to=$2; shift; done
[ "$1" = @fontsource-variable/gelasio ] || { echo "404 $1" >&2; exit 1; }
mkdir -p "$to/node_modules/$1/files"
echo "@font-face { font-family: 'Gelasio Variable'; src: url(./files/a.woff2) }" | tee "$to/node_modules/$1/index.css" > "$to/node_modules/$1/wght-italic.css"
`);
  chmodSync(join(bin, "npm"), 0o755);
  const fonts = (font: string) => spawnSync("python3", ["-c", "import sys; from brand import fonts; print(fonts({'font': sys.argv[1]}, '.')['main'])", font], { cwd: at, encoding: "utf8", env: { ...process.env, PATH: bin + delimiter + process.env.PATH } });
  const good = fonts("Gelasio");
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /^'Gelasio Variable',/);
  assert.match(readFileSync(join(at, "out/fonts/fonts.css"), "utf8"), /url\(\.\/gelasio\/a\.woff2\)/);
  assert.deepEqual(readdirSync(join(dir, "work/node_modules")), []);
  assert.match(readFileSync(join(at, "npm.log"), "utf8"), /--before 20\d\d-\d\d-\d\d /);
  const none = fonts("Nosuch Sans");
  assert.equal(none.status, 1);
  assert.match(none.stderr, /The font "Nosuch Sans" didn't come/);
});

const example = JSON.parse(S["film.md"].match(/```json\n([\s\S]*?)\n```/)![1]);
const words = (text: string, from = 0.4, each = 0.3) => ({ language: "en", words: text.split(" ").map((word, i) => ({ word, start: +(from + i * each).toFixed(2), end: +(from + i * each + each * 0.8).toFixed(2) })) });
const numpy = spawnSync("python3", ["-c", "import numpy"]).status === 0;
assert.ok(numpy || !process.env.CI, "CI has no numpy: install it for this group (.github/workflows/checks.yml)");
if (!numpy) console.log("(no numpy here: make.py's plan isn't checked)");
else
  await test("make.py: film.md's example is an edit it takes; cuts keep to whole words with a little air; captions are phrases; wrong edits are refused in words", () => {
    // Each spoken second has words, so every piece falls between some
    writeFileSync(join(dir, "in.mp4.json"), JSON.stringify(words(Array.from({ length: 80 }, (_, i) => (i % 9 === 8 ? "loaf." : "bread")).join(" "), 0.1)));
    const plan = (film: unknown, height = 1920) => {
      writeFileSync(join(dir, "film.json"), JSON.stringify(film));
      const r = spawnSync("python3", ["-c", `import json, numpy as np, plan as M, edges
edges.grey = lambda clip, t: np.full((200, 200), 255)
M.probe = lambda path: {"streams": [{"codec_type": "video", "width": 1080, "height": ${height}}] if path.endswith(".mp4") else []}
M.audible = lambda path: True
M.HERE = "."
P = M.plan(json.load(open("film.json")))
print(json.dumps(P))`], { cwd: dir, encoding: "utf8" });
      return r.status === 0 ? JSON.parse(r.stdout) : r.stderr.trim();
    };
    const P = plan(example);
    assert.equal(typeof P, "object", String(P));
    assert.deepEqual(P.beats.map((b: any) => b.type), example.beats.map((b: any) => b.type));
    let t = 0;
    for (const b of P.beats) {
      assert.ok(Math.abs(b.t - t) < 1e-6, "beats follow each other");
      for (const x of [b.t, b.t + b.d, ...(b.cuts ?? []).map((c: number) => b.t + c)]) assert.ok(Math.abs(x * 30 - Math.round(x * 30)) < 1e-6, `on a whole frame, else the page and the picture change in different ones: ${x}`);
      t = b.t + b.d;
      for (const c of b.caps ?? []) {
        assert.ok(c.a >= b.t - 0.001 && c.b <= b.t + b.d + 0.001, "a caption stays in its beat");
        assert.ok(c.words.map((w: any) => w[0]).join(" ").length <= 40, "a phrase, not a paragraph");
      }
    }
    assert.ok(Math.abs(t - P.dur) < 0.05);
    const heard = words(Array.from({ length: 80 }, () => "x").join(" "), 0.1).words;
    for (const v of P.voice) assert.ok(!heard.some((w) => (v.a > w.start + 0.001 && v.a < w.end - 0.001) || (v.b > w.start + 0.001 && v.b < w.end - 0.001)), `no cut inside a word: ${v.a} to ${v.b}`);
    // The words are lit as they are said; a title that is said isn't a caption too; the end stays readable; a card without a voice is short
    const [hook, title] = P.beats, end = P.beats.at(-1);
    assert.ok(hook.w > 0 && hook.words.length > 3 && title.w > 0, "hook and title over the picture");
    assert.ok(end.d >= 3.15);
    assert.ok(P.beats.every((b: any) => b.type !== "card" || b.d <= 3.01));
    const one = (beat: object, more: object = {}) => plan({ ...example, spelling: {}, ...more, beats: [beat, { type: "end" }] }).beats[0];
    const saidTitle = one({ type: "title", text: "bread bread", accent: "bread", clip: "in.mp4", from: 0.1, to: 1.0 });
    assert.deepEqual(saidTitle.caps, []);
    assert.deepEqual(saidTitle.words.map((w: any) => w[2]), [0, 0, 1]);
    assert.ok(one({ type: "title", text: "Something else", clip: "in.mp4", from: 0.1, to: 1.0 }).caps.length > 0);
    assert.equal(one({ type: "title", text: "No picture", clip: "in.wav", from: 1, to: 2 }).w, undefined);
    assert.equal(one({ type: "hook", clip: "in.mp4", from: 0.1, to: 1.0, full: true }).w, undefined);
    // spelling in one beat goes before the film's
    const cap = (b: any) => b.caps.flatMap((c: any) => c.words.map((w: any) => w[0]));
    const piece = { type: "clip", clip: "in.mp4", from: 0.1, to: 1.0 };
    assert.ok(cap(one(piece, { spelling: { bread: "rye" } })).every((w: string) => w === "rye"));
    assert.ok(cap(one({ ...piece, spelling: { bread: "oats" } }, { spelling: { bread: "rye" } })).every((w: string) => w === "oats"));
    // A name heard as two words: one in the captions, and all of it in the sound
    const heardIn = (spelling: object) => plan({ ...example, spelling, beats: [{ type: "clip", clip: "name.mp4", from: 0.3, to: 1.6 }, { type: "end" }] });
    writeFileSync(join(dir, "name.mp4.json"), JSON.stringify(words("Now Kestrel B counts B", 0.4)));
    const name = heardIn({ Kestrel: "Kestrelby", B: "" });
    assert.deepEqual(cap(name.beats[0]), ["Now", "Kestrelby", "counts"]);
    assert.deepEqual([name.voice[0].a, name.voice[0].b], [heardIn({}).voice[0].a, heardIn({}).voice[0].b]);
    // A title with some of the voice's words, not said so: they would stand there twice
    const title2 = (text: string) => plan({ ...example, spelling: {}, beats: [{ type: "title", text, clip: "name.mp4", from: 0.3, to: 1.8 }, { type: "end" }] }).beats[0];
    writeFileSync(join(dir, "name.mp4.json"), JSON.stringify(words("Now Kestrelby counts everything quickly", 0.4)));
    assert.deepEqual(title2("Kestrelby counts for you").twice, ["counts", "kestrelby"]);
    assert.deepEqual(title2("The stock, solved").twice, []);
    // Marks on the lines of one headline are one block, others stay their own
    assert.deepEqual(one({ ...piece, mark: [[0.1, 0.1, 0.7, 0.05], [0.1, 0.15, 0.3, 0.05], [0.1, 0.6, 0.3, 0.05]] }).mark.map((m: number[]) => m.map((x) => +x.toFixed(3))), [[0.1, 0.1, 0.7, 0.1], [0.1, 0.6, 0.3, 0.05]]);
    // focus: a point, or a box to keep, in parts of the piece that is shown
    assert.deepEqual(one({ ...piece, focus: [0.5, 0.5] }).keep, undefined);
    assert.deepEqual(one({ ...piece, crop: [0, 0.5, 1, 0.5], focus: [0.25, 0.6, 0.5, 0.2] }).keep.map((x: number) => +x.toFixed(3)), [0.25, 0.2, 0.5, 0.4]);
    writeFileSync(join(dir, "half.mp4.json"), JSON.stringify({ ...words("bread bread"), until: 1 }));
    assert.match(String(plan({ ...example, beats: [{ ...piece, clip: "half.mp4" }] })), /The words of half\.mp4 aren't finished/);
    assert.match(String(plan({ ...example, size: "tall" })), /size is vertical, square or wide/);
    assert.match(String(plan({ ...example, beats: [{ type: "clip", clip: "in.mp4", from: 5, to: 2 }] })), /Beat 1 \(clip\): from 5 to 2 isn't a piece of a clip/);
    assert.match(String(plan({ ...example, beats: [{ type: "clip", clip: "in.mp4", from: 1, to: 2, crop: [0, 0, 1080, 900] }] })), /a box is \[x, y, width, height\] in parts of the picture/);
    assert.match(String(plan({ ...example, beats: [{ type: "intro" }] })), /type is hook, title, clip, chat, card or end/);
    // A move nobody would see, and a phone's screen nobody can read, are refused in words
    const crop = [0, 0.1, 1, 0.5];
    assert.match(String(plan({ ...example, beats: [{ ...piece, crop, ask: true, to: 6 }] })), /the question has \d+ words: at most 12, so from and to around the part that asks/);
    assert.match(String(plan({ ...example, beats: [{ ...piece, crop, zoom: [0, 0.1, 1, 0.3] }] })), /zoom goes 1\.00 times closer, which nobody sees: a box of at most 0\.8 of the crop's/);
    assert.equal(typeof plan({ ...example, beats: [{ ...piece, crop, zoom: [0.1, 0.2, 0.5, 0.2] }, { type: "end" }] }), "object");
    assert.match(String(plan({ ...example, beats: [{ ...piece, clip: "in.mp4" }] }, 2400)), /a phone's screen is too small to read whole: give crop/);
    assert.match(String(plan({ ...example, beats: [{ ...piece, clip: "in.mp4", focus: [0.5, 0.5] }] }, 2400)), /give crop/);
    assert.equal((plan({ ...example, beats: [{ ...piece, crop, fill: true }, { type: "end" }] }, 2400) as any).beats[0].whole, false);
  });

const ffmpeg = spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;
assert.ok(ffmpeg || !process.env.CI, "CI has no ffmpeg: install it for this group (.github/workflows/checks.yml)");
if (!numpy || !ffmpeg) console.log("(no numpy or ffmpeg here: late sound and strange file names aren't checked)");
else
  await test("sound that starts later than the picture stays with it, and check.py hears when it doesn't; a file name never runs", () => {
    const at = join(dir, "late");
    mkdirSync(at);
    for (const f of FILES) copyFileSync(join(dir, f), join(at, f));
    const odd = `$(touch ran) \`touch ran\`; touch 'ran' "x".mov`;
    const r = spawnSync("python3", ["-c", `
import subprocess, sys, numpy as np, plan as M, make, check
odd, rng = sys.argv[1], np.random.default_rng(1)
x = rng.normal(0, .15, 5 * 16000) * np.repeat(rng.random(50) > .45, 1600); x[:1600] = .3; x.astype("<f4").tofile("x.f32")
subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=gray:s=360x640:r=30:d=6", "-f", "f32le", "-ar", "16000", "-ac", "1", "-i", "x.f32", "-map", "0:v", "-map", "1:a", "-af", "asetpts=PTS+0.9/TB", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "./" + odd], check=True)
make.take(odd, "in.mp4")
first = lambda p: int(np.argmax(np.abs(p) > .05)) / 16000
print("starts", round(first(M.pcm(odd, rate=16000)), 2), round(first(M.pcm("in.mp4", rate=16000)), 2))
voice = M.pcm("in.mp4", rate=16000)[16000 * 1:16000 * 4]
for name, late in (("right", 0), ("early", -.4)):
    film = np.zeros(16000 * 6, "<f4"); i = int((1 + late) * 16000); film[i:i + len(voice)] = voice; film.tofile("f.f32")
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "f32le", "-ar", "16000", "-ac", "1", "-i", "f.f32", name + ".wav"], check=True)
    print(name, check.sync(name + ".wav", {"voice": [{"clip": "in.mp4", "t": 1, "a": 1, "b": 4}]}))
M.heard["in.mp4"] = [{"word": "x", "start": i / 10, "end": i / 10 + .1} for i in range(8)]
print("words", check.sync("right.wav", {"voice": [{"clip": "in.mp4", "t": 1, "a": 1, "b": 4}]}))`, odd], { cwd: at, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^starts 0\.(89|9|91|92) 0\.(89|9|91|92)$/m);
    assert.match(r.stdout, /^right \[\]$/m);
    assert.match(r.stdout, /^early .*the voice at 1\.0 s is 0\.(39|4|40|41) s too early/m);
    assert.match(r.stdout, /^words .*8 of its 8 words are where it is silent/m);
    assert.equal(existsSync(join(at, "ran")), false);
  });

if (numpy && ffmpeg)
  await test("a question by voice and its answer in text: the answer comes in line by line; a film with little voice is as loud as any; check.py takes a piece of time", () => {
    const at = join(dir, "chat");
    mkdirSync(at);
    for (const f of FILES) copyFileSync(join(dir, f), join(at, f));
    const r = spawnSync("python3", ["-c", `
import json, os, re, subprocess, numpy as np, plan as M, make, check, edges as edge
# A white screen with a bubble and an answer of three lines
g = np.full((2340, 1080), 255, np.uint8); g[360:560, 250:1030] = 225
letters = np.arange(500) % 14 < 6  # thin, close together
for y in (400, 470, 640, 707, 774): g[y:y + 40, 300:800][:, letters] = 0
g.tofile("g.raw"); n = 16000 * 12; x = np.random.default_rng(1).normal(0, .05, n) * (np.arange(n) < 16000 * 1.6); x.astype("<f4").tofile("x.f32")
subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "gray", "-s", "1080x2340", "-r", "1", "-stream_loop", "11", "-i", "g.raw", "-f", "f32le", "-ar", "16000", "-ac", "1", "-i", "x.f32", "-vf", "fps=30,format=yuv420p", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "in.mp4"], check=True)
json.dump({"words": [{"word": w, "start": .3 + i * .3, "end": .5 + i * .3} for i, w in enumerate("Two loaves on Saturday?".split())]}, open("in.mp4.json", "w"))
chat = {"type": "chat", "clip": "in.mp4", "from": .2, "to": 1.5, "at": 5, "bubble": [.23, .153, .725, .087], "answer": [.07, .27, .7, .083], "quote": "Two loaves"}
P = M.plan({"beats": [chat, {"type": "clip", "clip": "in.mp4", "from": 2, "to": 10, "crop": [0, .1, 1, .4], "mute": True}, {"type": "end"}]}); ask, answer = P["beats"][:2]
print("ask", [w[0] for w in ask["words"]], ask["caps"], "lines", len(answer["grow"]) - 1, answer["d"] < 2.6, len(P["voice"]))
edges = lambda more: edge.edges(M.plan({"beats": [{**chat, **more}, {"type": "end"}]}))
print("fine", edges({}), "too high a box", edges({"answer": [.07, .27, .7, .4]}), len(M.plan({"beats": [{**chat, "answer": [.07, .27, .7, .4]}]})["beats"][1]["grow"]) - 1)
for name, more in (("top", {"bubble": [.23, .185, .725, .055]}), ("left", {"bubble": [.5, .153, .455, .087], "answer": [.4, .27, .4, .083]}), ("right", {"bubble": [.23, .153, .3, .087], "answer": [.07, .27, .4, .083]})): print(name, edges(more))
for words, lines in ((2, 1), (2, 3), (9, 3)):
    b = M.plan({"beats": [{**chat, "quote": " ".join(["loaf"] * words), "answer": [.07, .27, .7, .083 if lines == 3 else .024]}]})["beats"][1]; print("read", words, lines, b["lines"], round(b["d"], 1), b["read"] <= b["d"])
# Frames: a dark site slides in on a light ground after a chat (cut at 10); then one frame, or its card, goes wrong
f = np.full((24, 192, 108), 240, np.uint8); boxes = {}; letters2 = (np.arange(80) % 6 < 3)
for i in range(24):
    y = 40 if i < 10 else 20 + max(0, 16 - i) * 3; y1 = y + (40 if i < 10 else 120); f[i, y:y1, 10:98] = 252 if i < 10 else 4; f[i, y + 6:y + 30, 14:94][:, letters2] = 60 if i < 10 else 220; boxes[i] = [100, y * 10, 980, y1 * 10]
def frames(change=None, at=10):
    g = f.copy()
    if change: x, y, X, Y = (int(v / 10) for v in boxes[at]); change(g[at], g[at, y:Y, x:X])
    return edge.flashes(g, [(10, False, False)], boxes)
def low(all_, card): card[len(card) // 2:] = 0
def none(all_, card): all_[:] = 240
def night(all_, card): all_[:] = 0
def white(all_, card): card[:] = 252
print("frames", frames(), [[len(frames(c, at)) for at in (9, 10, 11)] for c in (none, night, white)], len(frames(low, 9)))
# A card without a picture on a black ground, before a chat (cut at 10): it fades out in its last frames; a frame without it is still found
n = np.zeros((24, 192, 108), np.uint8); n[:, 6:8, :50] = 90; n[:10, 24:180, 4:104] = 13; n[:10, 60:78, 14:94][:, :, letters2] = 255; n[10:, 60:100, 10:98] = 250
for i, k in ((8, .8), (9, .45)): n[i, 24:] = n[i, 24:] * k
gone = n.copy(); gone[9, 24:] = 0; print("fades", edge.flashes(n, [(10, True, False)], {}), [x[:2] for x in edge.flashes(gone, [(10, True, False)], {})])
print("opens", check.opens([{"t": 0, "w": 1}, {"t": 2.3}, {"t": 3.8, "w": 1}]), check.opens([{"t": 0}, {"t": 2.3}, {"t": 3.8, "w": 1}]))
# hide: the colour next to it, in a chat too, and only on what stands still
box = [.2, 703 / 2340, .6, 49 / 2340]; H = M.plan({"beats": [{**chat, "hide": [box]}, {"type": "clip", "clip": "in.mp4", "from": 2, "to": 4, "crop": [0, .1, 1, .4], "hide": [box], "mute": True}]})
print("hide lines", H["beats"][1]["lines"], edge.edges(H)); os.makedirs(M.OUT, exist_ok=True); make.film(H, 1)
for p in H["pics"][1:]:
    seen = edge.grey(M.OUT + "/base.mp4", p["t"] + .1); k = p["to"][0] / p["crop"][2]; at = lambda x, y: [int((x - p["crop"][0]) * k), int((y - p["crop"][1]) * k)]; (x0, y0), (x1, y1) = at(230, 704), at(840, 750); part = seen[y0:y1, x0:x1]; print("hidden", int(part.min()) > 245, int(seen[at(300, 660)[1], x0:x1].min()) < 100)
def moves(name, draw):
    v = np.full((60, 1920, 1080), 255, np.uint8)
    for i in range(60): draw(v[i], i)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "gray", "-s", "1080x1920", "-r", "30", "-i", "-", "-vf", "format=yuv420p", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "20", "moves.mp4"], input=v.tobytes(), check=True)
    F = {"beats": [{"type": "clip", "clip": "moves.mp4", "from": 0, "to": 2, "crop": [0, .1, 1, .5], "hide": [[.1, .25, .8, .03]], "mute": True}]}; json.dump({**F, "brand": {"name": "x"}}, open("film.json", "w")); print("hide", name, len(edge.leaks(M.plan(F))))
small = np.arange(120) % 9 < 3
def ink(g, y, v): g[y:y + 26, 300:420][:, small] = v
moves("still", lambda g, i: ink(g, 490, 60))
moves("elsewhere", lambda g, i: (ink(g, 490, 60), ink(g, 800 + i, 60)))
moves("pale", lambda g, i: ink(g, 490 + (45 if i > 40 else 0), 190))
moves("once", lambda g, i: ink(g, 490 + (45 if i == 31 else 0), 60))
moves("below", lambda g, i: (ink(g, 490, 60), i > 30 and ink(g, 545, 60)))
said = subprocess.run(["python3", "make.py", "final"], capture_output=True, text=True); print("final", said.returncode, said.stderr.strip().replace("\\n", " ")[:120], os.path.exists("final.mp4"))
P5 = M.plan({"beats": [chat]}); P5["beats"][1]["lines"] = 9; print("long", edge.edges(P5)[1])
photo = np.random.default_rng(2).normal(0, 1, (240, 108)).cumsum(0).cumsum(1); photo = np.kron(128 + 100 * np.sin(photo / 40), np.ones((10, 10)))
print("photo", edge.cut(photo, (200, 300, 800, 1700), .16, ("top", "bottom", "left", "right")))
os.makedirs(M.OUT, exist_ok=True); make.sound(P, "soft"); r = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", M.OUT + "/mix.wav", "-af", "ebur128", "-f", "null", "-"], capture_output=True).stderr.decode()
print("loud", -14.6 < float(re.findall(r"I:\\s+(-?[\\d.]+)", r)[-1]) < -13.2, "stereo" in r)
# A desktop's chat: small letters in a wide box. The last line stays, however low or short it is, also under a picture
for W, H, px in ((1920, 1080, 16), (2880, 1620, 24), (2880, 1620, 16)):
    for last, high, long in (("line", px, 300), ("no", px // 2, 24), ("dots", 3, 24), ("picture", px, 300)):
        g = np.full((H, W), 255, np.uint8); y = 400; stripes = np.arange(600) % 10 < 4
        if last == "picture": g[y:y + 200, 700:900] = np.arange(200) // 2 + 60; y += 200 + px
        for h, n in ((px, 600), (px, 600), (high, long)): g[y:y + h, 700:700 + n][:, stripes[:n]] = 0; end = y + h; y += px * 3 // 2 + px - h
        g.tofile("g.raw"); subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "gray", "-s", f"{W}x{H}", "-r", "1", "-stream_loop", "2", "-i", "g.raw", "-vf", "format=yuv420p", "-c:v", "libx264", "-preset", "ultrafast", "wide.mp4"], check=True)
        def bottom(low):
            P = M.plan({"size": "wide", "beats": [{**chat, "clip": "wide.mp4", "at": 1, "quote": "", "voice": {"clip": "in.mp4", "from": .2, "to": 1.5}, "bubble": [.5, .2, .2, .1], "answer": [690 / W, 390 / H, 900 / W, (low - 390) / H]}]})
            c = P["pics"][1]["crop"]; return c[1] + c[3] - end, P["beats"][1]["lines"], edge.edges(P)[0]
        got = [bottom(end + d) for d in (8, 300, -high // 3 if high > 5 else 0)]
        if not all(0 <= d < 25 and n == 3 + (last == "picture") and not w for d, n, w in got): print("WIDE", W, px, last, got)
        # (a box for the lines above it isn't blamed for the next one)
        d, n, w = bottom(y - (px * 3 // 2 + px - high) - px // 4)
        if last == "line" and (n != 2 or w): print("WIDE two", W, px, d, n, w)
g = np.full((1080, 1920), 255, np.uint8); g[500:534, 700:1300][:, np.arange(600) % 14 < 6] = 0
print("two rows left", edge.cut(g.astype(int), (600, 400, 1400, 532), .45, ("bottom",)), edge.cut(g.astype(int), (600, 400, 1400, 502), .45, ("bottom",)), edge.cut(g.astype(int), (600, 400, 1400, 540), .45, ("bottom",)))
subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", "in.mp4", "-an", "-c", "copy", "mute.mp4"], check=True)
Q = M.plan({"beats": [{"type": "clip", "clip": "mute.mp4", "from": 1, "to": 9, "crop": [0, .1, 1, .4]}]}); make.sound(Q, "soft"); r = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", M.OUT + "/mix.wav", "-af", "ebur128", "-f", "null", "-"], capture_output=True).stderr.decode()
print("no voice", Q["voice"], float(re.findall(r"I:\\s+(-?[\\d.]+)", r)[-1]) < -18)
print("times", [round(t, 1) for t in check.times(["1.5", "1:02.5"])], len(check.times(["0:10-0:22"])), check.times(["0:10-0:22"])[-1])`], { cwd: at, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^ask \['Two', 'loaves', 'on', 'Saturday\?'\] \[\] lines 3 True 1$/m);
    assert.match(r.stdout, /^fine \(\[\], \[\]\) too high a box \(\[\], \[\]\) 3$/m);
    for (const side of ["top", "left", "right"]) assert.match(r.stdout, new RegExp(`^${side} .*the ${side} edge of bubble or answer goes through letters`, "m"));
    assert.match(r.stdout, /^long .*9 lines are small and quickly gone/m);
    // (time to read by the quote's words and the lines shown)
    const read = [...r.stdout.matchAll(/^read (\d) (\d) (\d) ([\d.]+) True$/gm)].map((m) => (assert.equal(m[2], m[3]), +m[4]));
    assert.ok(read.length === 3 && read[0] < read[1] && read[1] + 1 < read[2] && read[2] < 4.5, String(read));
    assert.match(r.stdout, /^frames \[\] \[\[1, 1, 1\], \[1, 1, 1\], \[1, 1, 1\]\] 1$/m);
    assert.match(r.stdout, /^fades \[\] \[\(8, 10\)\]$/m);
    assert.match(r.stdout, /^opens 0 3\.8$/m);
    assert.match(r.stdout, /^hide lines 2 \(\[\], \[\]\)\nhidden True True\nhidden True True$/m);
    assert.deepEqual([...r.stdout.matchAll(/^hide (\w+) (\d)$/gm)].map((m) => m[1] + m[2]), ["still0", "elsewhere0", "pale1", "once1", "below1"]);
    assert.match(r.stdout, /^final 1 No film: what hide covers may show\. WRONG beat at 0\.0 s: the picture moves under or just beside hide.* False$/m);
    assert.match(r.stdout, /^photo \[\]$/m);
    assert.doesNotMatch(r.stdout, /^WIDE/m);
    assert.match(r.stdout, /^two rows left \['bottom'\] \['bottom'\] \[\]$/m);
    assert.match(r.stdout, /^loud True True$/m);
    assert.match(r.stdout, /^no voice \[\] True$/m); // (softer, without a voice)
    assert.match(r.stdout, /^times \[1\.5, 62\.5\] 12 22\.0$/m);
  });

await test("readSkill: the skill for a company that may have a computer; for others not in the list and not there", async () => {
  const has = async (computer: boolean) => ((await skillText(DEFAULT_BRAND, undefined, undefined, undefined, computer)).skills as { skill: string }[]).some((s) => s.skill === "edit-video");
  assert.deepEqual(COMPUTER_SKILLS, ["edit-video"]);
  assert.equal(await has(true), true);
  assert.equal(await has(false), false);
  assert.match(String((await skillText(DEFAULT_BRAND, "edit-video", undefined, undefined, true)).text), /^---\nname: edit-video/);
  assert.deepEqual(await skillText(DEFAULT_BRAND, "edit-video"), { error: "No skill edit-video." });
  assert.ok("text" in (await skillText(DEFAULT_BRAND, "grow")));
});

// ---------- The films (OP_RENDER) ----------

const RENDER = process.env.OP_RENDER;
if (RENDER) {
  // Loud and soft without a fixed beat, as speech is: with one, check.py can't tell early from late
  const tone = (n: number) => `aevalsrc=0.12*sin(${2 * Math.PI * (180 + n * 40)}*t)*(1.1+sin(27*t+5*sin(2.3*t)+4*sin(5.1*t))):s=48000:d=14`;
  const say = (lang: string, name: string, slogan: string, brand: object, hook: string, text: string, title: [string, string], card: object, size = "vertical", line = "wave") => ({ lang, hook, text, film: { size, language: lang, line, sound: "soft", brand: { name, slogan, address: "example.com", ...brand }, beats: [
    { type: "hook", clip: "in.mp4", from: 0.3, to: 0.3 + hook.split(" ").length * 0.3 },
    { type: "title", text: title[0], accent: title[1], clip: "in.mp4", from: 9, to: 11, mute: true },
    { type: "clip", clip: "in.mp4", from: 4.9, to: 4.9 + text.split(" ").length * 0.3, focus: [0.3, 0.2, 0.4, 0.25], tag: name.split(" ")[0] },
    { type: "card", ...card },
    { type: "clip", clip: "in.mp4", from: 1, to: 4, crop: [0, 0.1, 1, 0.5], tag: "Screen", zoom: [0.2, 0.2, 0.5, 0.3], mute: true, label: slogan },
    { type: "end" }
  ] } });
  // A recording of a whole desktop: pieces of it as the hook, under a title, with a mark, a tag and a card
  const desktop = (size: string) => {
    const s = say("en", "Kestrelby", "Stock that counts itself.", { color: "#624ce6", font: "Manrope" }, "Monday used to start with a stock count.", "Twelve boxes of oat milk, that is two days.", ["The shelf,", "solved."], {}, size, "steps");
    const screen = { clip: "in.mp4", crop: [0.17, 0.06, 0.6, size === "wide" ? 0.72 : 0.6] }, [hook, title, clip, , , end] = s.film.beats as any[];
    return { ...s, picture: "1920x1080", film: { ...s.film, beats: [{ ...hook, ...screen }, { ...title, ...screen, mute: false, from: 4.9, to: 7.6 }, { ...clip, ...screen, focus: undefined, mark: [[0.3, 0.2, 0.2, 0.05]], quote: "12 boxes" }, { type: "card", title: "Sunday stays Sunday", ...screen, from: 1, to: 4, mute: true }, end] } };
  };
  const SAMPLES: Record<string, { lang: string; hook: string; text: string; film: object; picture?: string; mute?: boolean }> = {
    light: say("en", "Saltmarsh Bakery", "Bread worth waking up for.", { color: "#a8432a" }, "We bake before you wake up.", "Every loaf rests for a whole day, so the crust sings.", ["A loaf that", "sings."], { kicker: "Why", number: "24 h", title: "Slow dough, loud crust", clip: "in.mp4", from: 11, to: 13.8, mute: true }),
    dark: say("en", "Nattlys", "Whisper it. Keep it.", { color: "#8b6cff", mode: "dark" }, "Your best ideas come at midnight.", "Tap once, talk, and put the phone away.", ["The notebook for", "half past two."], { title: "No cloud. No account.", text: "It stays on your phone." }, "vertical", "pulse"),
    german: say("de", "Wärmewerk Süd", "Wärme ohne Wartezeit.", { color: "#ffd21f" }, "Ihre Heizung ist älter als Ihr Auto?", "Die Fördermittelberatung und die Netzbetreiberanmeldung übernehmen wir, auch die Geschwindigkeitsüberwachung.", ["Wärmepumpen-installation", "in drei Tagen."], { title: "Förderung und Netzanmeldung" }, "wide", "steps"),
    desktopWide: desktop("wide"),
    desktopSquare: desktop("square"),
    square: say("pt", "Estúdio Maré", "Respira. O mar ensina.", { color: "#9fd3e6", paper: "#ffffff" }, "O mar não espera ninguém.", "A manhã começa com respiração, à beira da água.", ["Yoga", "à beira-mar"], { number: "3×", title: "Terça, quinta e sábado" }, "square")
  };
  // A recording of a phone's chat: questions by voice, answers in text
  const chat = (size: string) => {
    const s = say("en", "Errandly", "Ask once.", { color: "#1c4fd6", font: "Manrope" }, "Can you ask the baker for two loaves on Saturday?", "And can you move my ride too?", ["Errands,", "out loud."], {}, size, "steps");
    const q = { type: "chat", clip: "in.mp4", at: 9, bubble: [0.23, 0.153, 0.725, 0.087], answer: [0.07, 0.273, 0.65, 0.085] }, beats = s.film.beats as any[];
    return { ...s, picture: "chat", film: { ...s.film, beats: [{ ...q, from: 0.3, to: 3.4, quote: "Two loaves are waiting for you" }, { ...q, from: 4.9, to: 7, label: "One question, two errands." }, { ...q, from: 4.9, to: 7, quote: "Done." }, beats.at(-1)] } };
  };
  // Without any voice: a clip that has no sound
  const quiet = say("en", "Fernhill Pots", "Made slowly.", { color: "#3c6e57" }, "x", "x", ["Forty pots", "a week."], {});
  const silent = { ...quiet, mute: true, film: { ...quiet.film, sound: "none", beats: [{ type: "hook", text: "One lump of clay, one hour.", clip: "in.mp4", from: 0.3, to: 2.8, mute: true }, { ...(quiet.film.beats[1] as object) }, { type: "clip", clip: "in.mp4", from: 1, to: 3.4, crop: [0, 0.1, 1, 0.5], label: "Made slowly.", mute: true }, { type: "end" }] } };
  Object.assign(SAMPLES, { silent, chat: chat("vertical"), chatWide: chat("wide"), chatSquare: chat("square") });
  const drawn = `
from PIL import Image, ImageDraw, ImageFont
f = ImageFont.load_default(46); im = Image.new("RGB", (1080, 2340), "#fff"); d = ImageDraw.Draw(im); d.rounded_rectangle((250, 360, 1030, 560), 50, fill="#dfe9f8")
d.multiline_text((300, 390), "Can you ask the baker for\\ntwo loaves on Saturday?", font=f, fill="#111", spacing=20)
d.multiline_text((90, 640), "Done. Two loaves are waiting for\\nyou on Saturday from nine, and I\\nmoved your ride to ten.", font=f, fill="#111", spacing=22); im.save("chat.png")`;
  for (const [name, s] of Object.entries(SAMPLES))
    await test(`a film for ${name}: made, and check.py finds nothing wrong (size, length, loudness, blank pictures, contrast, text in the safe area)`, () => {
      const to = join(RENDER, "films", name);
      mkdirSync(to, { recursive: true });
      for (const f of FILES) copyFileSync(join(dir, f), join(to, f));
      if (!existsSync(join(to, "package.json"))) writeFileSync(join(to, "package.json"), '{"private":true}');
      const heard = words(s.hook).words.concat(words(s.text, 5).words);
      writeFileSync(join(to, "in.mp4.json"), JSON.stringify({ language: s.lang, words: heard }));
      writeFileSync(join(to, "film.json"), JSON.stringify(s.film));
      const go = (cmd: string, args: string[]) => {
        const r = spawnSync(cmd, args, { cwd: to, encoding: "utf8", env: { ...process.env, PATH: `${join(RENDER, "node_modules/.bin")}:${process.env.PATH}`, DO_NOT_TRACK: "1", HYPERFRAMES_NO_TELEMETRY: "1" } });
        assert.equal(r.status, 0, `${args.join(" ")}\n${r.stdout}${r.stderr}`);
        return r.stdout;
      };
      if (s.picture === "chat") go("python3", ["-c", drawn]);
      go("ffmpeg", ["-v", "error", "-y", ...(s.picture === "chat" ? ["-loop", "1", "-framerate", "30", "-t", "14", "-i", "chat.png"] : ["-f", "lavfi", "-i", `testsrc2=s=${s.picture ?? "1080x1920"}:r=30:d=14`]), ...(s.mute ? [] : ["-f", "lavfi", "-i", tone(name.length)]), "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "in.mp4"]);
      go("python3", ["make.py", "draft"]);
      const says = go("python3", ["check.py", "draft.mp4"]);
      assert.match(says, /moments looked at/);
      assert.doesNotMatch(says, /WRONG/);
      go("python3", ["check.py", "draft.mp4", "sheet", "beats.jpg", "beats"]);
    });
}

console.log(`${passed} passed`);
