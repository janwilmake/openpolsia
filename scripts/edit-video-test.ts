// Tests for the edit-video skill (skills/edit-video/): the template as the
// skill serves it, taken apart with the skill's own command (template.md's
// script), then: each file parses, versions are pinned, nothing is fetched
// from elsewhere while it draws; brand.py makes any brand's colours readable
// (contrast, for a few hundred of them); film.md's example is an edit
// make.py takes; readSkill leaves the skill out for a company without a
// computer. make.py's plan needs numpy: without it that part is skipped.
//
// The film itself needs ffmpeg, ffprobe and HyperFrames with its Chrome, so
// CI doesn't make one. On a machine that has them, with made-up clips
// (drawn pictures, tones) for four invented brands, each checked by check.py:
//   OP_RENDER=<a folder whose node_modules has hyperframes> node scripts/check.mjs edit-video
// The films stay in <that folder>/films to look at.
// Run: node scripts/check.mjs edit-video
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPUTER_SKILLS, SKILL_SOURCES, skillText } from "../src/mcp/mcp-skills";
import { DEFAULT_BRAND } from "../src/platform/brand";

let passed = 0;
const test = async (name: string, f: () => unknown) => {
  await f();
  passed++;
  console.log(`ok ${name}`);
};
const S = SKILL_SOURCES["edit-video"];
const FILES = ["brand.py", "check.py", "draw.js", "film.js", "index.html", "make.py", "setup.sh"];

const dir = mkdtempSync(join(tmpdir(), "edit-video-"));
const command = S["template.md"].match(/```bash\n([\s\S]*?)\n```/)![1];
await test("template.md's own script gets the seven files, as they are in the skill", () => {
  const awk = command.match(/^awk .*all\.md$/m)![0];
  const names = command.match(/^for f in (.+); do$/m)![1].split(" ").map((n) => `${n}.md`);
  assert.deepEqual([...names].sort(), Object.keys(S).filter((n) => n.startsWith("template")).sort(), "the script gets every template file");
  writeFileSync(join(dir, "all.md"), names.map((n) => S[n]).join(""));
  execFileSync("bash", ["-c", awk], { cwd: dir });
  assert.deepEqual(readdirSync(dir).filter((f) => f !== "all.md").sort(), FILES);
  for (const f of FILES) assert.ok(names.some((n) => S[n].includes(readFileSync(join(dir, f), "utf8"))), `${f}: whole`);
  assert.match(command, /raw\.githubusercontent\.com\/janwilmake\/openpolsia\/main\/skills\/edit-video\/\$f\.md/);
});

const read = (f: string) => readFileSync(join(dir, f), "utf8");
await test("each file parses; versions are pinned; the page asks nothing from elsewhere and needs no GSAP or Remotion", () => {
  for (const f of ["film.js", "draw.js"]) execFileSync(process.execPath, ["--check", join(dir, f)]);
  execFileSync("bash", ["-n", join(dir, "setup.sh")]);
  execFileSync("python3", ["-c", "import ast,sys\nfor f in sys.argv[1:]: ast.parse(open(f, encoding='utf-8').read())", ...FILES.filter((f) => f.endsWith(".py")).map((f) => join(dir, f))]);
  for (const [, version] of read("setup.sh").matchAll(/(?:hyperframes@|faster-whisper==)(\S+)/g)) assert.match(version, /^\d+\.\d+\.\d+$/);
  for (const f of ["index.html", "film.js", "draw.js"]) {
    assert.doesNotMatch(read(f).replace(/http:\/\/www\.w3\.org\/\S+/g, ""), /https?:\/\/|gsap|remotion|Math\.random|Date\.now|performance\.now/i, f);
  }
  assert.match(read("setup.sh"), /HYPERFRAMES_NO_TELEMETRY=1/);
});

const python = (code: string, ...args: string[]) => {
  const r = spawnSync("python3", ["-c", code, ...args], { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
await test("brand.py: every text is readable on its ground, for any brand colour, light or dark, with odd papers and inks too", () => {
  const bad = python(`
import itertools
from brand import theme, contrast
levels, bad, n = ("00", "44", "88", "bb", "ff"), [], 0
for c in itertools.product(levels, repeat=3):
    for more in ({}, {"mode": "dark"}, {"paper": "#ffffff"}, {"paper": "#0a0a0a"}, {"paper": "#fff4d6", "ink": "#c9b37a"}):
        b = dict(color="#" + "".join(c), **more); t = theme(b); n += 1
        for a, on, least in (("ink", "paper", 7), ("ink", "card", 7), ("accent", "paper", 4.5), ("accent", "card", 4.5), ("on", "color", 4.5), ("line", "paper", 1.9), ("color", "paper", 1.3)):
            if contrast(t[a], t[on]) < least: bad.append((b, a, on, round(contrast(t[a], t[on]), 2)))
print(n, len(bad), bad[:5])`);
  assert.match(bad, /^625 0 /, bad);
});

const example = JSON.parse(S["film.md"].match(/```json\n([\s\S]*?)\n```/)![1]);
const words = (text: string, from = 0.4, each = 0.3) => ({ language: "en", words: text.split(" ").map((word, i) => ({ word, start: +(from + i * each).toFixed(2), end: +(from + i * each + each * 0.8).toFixed(2) })) });
const numpy = spawnSync("python3", ["-c", "import numpy"]).status === 0;
if (!numpy) console.log("(no numpy here: make.py's plan isn't checked)");
else
  await test("make.py: film.md's example is an edit it takes; cuts keep to whole words with a little air; captions are phrases; wrong edits are refused in words", () => {
    // Each spoken second has words, so every piece falls between some
    writeFileSync(join(dir, "in.mp4.json"), JSON.stringify(words(Array.from({ length: 80 }, (_, i) => (i % 9 === 8 ? "loaf." : "bread")).join(" "), 0.1)));
    const plan = (film: unknown) => {
      writeFileSync(join(dir, "film.json"), JSON.stringify(film));
      const r = spawnSync("python3", ["-c", `import json, make as M
M.probe = lambda path: {"streams": [{"codec_type": "video", "width": 1080, "height": 1920}]}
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
      assert.ok(Math.abs(b.t - t) < 0.05, "beats follow each other");
      t = b.t + b.d;
      for (const c of b.caps ?? []) {
        assert.ok(c.a >= b.t - 0.001 && c.b <= b.t + b.d + 0.001, "a caption stays in its beat");
        assert.ok(c.words.map((w: any) => w[0]).join(" ").length <= 40, "a phrase, not a paragraph");
      }
    }
    assert.ok(Math.abs(t - P.dur) < 0.05);
    const heard = words(Array.from({ length: 80 }, () => "x").join(" "), 0.1).words;
    for (const v of P.voice) assert.ok(!heard.some((w) => (v.a > w.start + 0.001 && v.a < w.end - 0.001) || (v.b > w.start + 0.001 && v.b < w.end - 0.001)), `no cut inside a word: ${v.a} to ${v.b}`);
    assert.match(String(plan({ ...example, size: "tall" })), /size is vertical, square or wide/);
    assert.match(String(plan({ ...example, beats: [{ type: "clip", clip: "in.mp4", from: 5, to: 2 }] })), /Beat 1 \(clip\): from 5 to 2 isn't a piece of a clip/);
    assert.match(String(plan({ ...example, beats: [{ type: "clip", clip: "in.mp4", from: 1, to: 2, crop: [0, 0, 1080, 900] }] })), /a box is \[x, y, width, height\] in parts of the picture/);
    assert.match(String(plan({ ...example, beats: [{ type: "intro" }] })), /type is hook, title, clip, card or end/);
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
  const tone = (n: number) => `sine=f=${180 + n * 40}:d=14,tremolo=f=5:d=0.9`;
  const say = (lang: string, name: string, slogan: string, brand: object, hook: string, text: string, title: [string, string], card: object, size = "vertical", line = "wave") => ({ lang, hook, text, film: { size, language: lang, line, sound: "soft", brand: { name, slogan, address: "example.com", ...brand }, beats: [
    { type: "hook", clip: "in.mp4", from: 0.3, to: 0.3 + hook.split(" ").length * 0.3 },
    { type: "title", text: title[0], accent: title[1] },
    { type: "clip", clip: "in.mp4", from: 4.9, to: 4.9 + text.split(" ").length * 0.3, zoom: [0.2, 0.2, 0.5, 0.4], tag: name.split(" ")[0] },
    { type: "card", ...card },
    { type: "clip", clip: "in.mp4", from: 1, to: 4, speed: 1, mute: true, label: slogan },
    { type: "end" }
  ] } });
  const SAMPLES = {
    light: say("en", "Saltmarsh Bakery", "Bread worth waking up for.", { color: "#a8432a" }, "We bake before you wake up.", "Every loaf rests for a whole day, so the crust sings.", ["A loaf that", "sings."], { kicker: "Why", number: "24 h", title: "Slow dough, loud crust" }),
    dark: say("en", "Nattlys", "Whisper it. Keep it.", { color: "#8b6cff", mode: "dark" }, "Your best ideas come at midnight.", "Tap once, talk, and put the phone away.", ["The notebook for", "half past two."], { title: "No cloud. No account.", text: "It stays on your phone." }, "vertical", "pulse"),
    german: say("de", "Wärmewerk Süd", "Wärme ohne Wartezeit.", { color: "#ffd21f" }, "Ihre Heizung ist älter als Ihr Auto?", "Die Fördermittelberatung und die Netzbetreiberanmeldung übernehmen wir, auch die Geschwindigkeitsüberwachung.", ["Wärmepumpen-installation", "in drei Tagen."], { title: "Förderung und Netzanmeldung" }, "wide", "steps"),
    square: say("pt", "Estúdio Maré", "Respira. O mar ensina.", { color: "#9fd3e6", paper: "#ffffff" }, "O mar não espera ninguém.", "A manhã começa com respiração, à beira da água.", ["Yoga", "à beira-mar"], { number: "3×", title: "Terça, quinta e sábado" }, "square")
  };
  for (const [name, s] of Object.entries(SAMPLES))
    await test(`a film for ${name}: made, and check.py finds nothing wrong (size, length, loudness, blank pictures, contrast, text in the safe area)`, () => {
      const to = join(RENDER, "films", name);
      mkdirSync(to, { recursive: true });
      for (const f of FILES) copyFileSync(join(dir, f), join(to, f));
      if (!existsSync(join(to, "package.json"))) writeFileSync(join(to, "package.json"), '{"private":true}');
      mkdirSync(join(to, "node_modules"), { recursive: true });
      if (!existsSync(join(to, "node_modules/.bin"))) symlinkSync(join(RENDER, "node_modules/.bin"), join(to, "node_modules/.bin"));
      const heard = words(s.hook).words.concat(words(s.text, 5).words);
      writeFileSync(join(to, "in.mp4.json"), JSON.stringify({ language: s.lang, words: heard }));
      writeFileSync(join(to, "film.json"), JSON.stringify(s.film));
      const go = (cmd: string, args: string[]) => {
        const r = spawnSync(cmd, args, { cwd: to, encoding: "utf8", env: { ...process.env, DO_NOT_TRACK: "1", HYPERFRAMES_NO_TELEMETRY: "1" } });
        assert.equal(r.status, 0, `${args.join(" ")}\n${r.stdout}${r.stderr}`);
        return r.stdout;
      };
      go("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=1080x1920:r=30:d=14", "-f", "lavfi", "-i", tone(name.length), "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "in.mp4"]);
      go("python3", ["make.py", "draft"]);
      assert.match(go("python3", ["check.py", "draft.mp4"]), /All good/);
      go("python3", ["check.py", "draft.mp4", "sheet", "beats.jpg", "beats"]);
    });
}

console.log(`${passed} passed`);
