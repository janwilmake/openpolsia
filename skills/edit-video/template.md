# The template: put it on the computer

One script gets the seven files from OpenPolsia's public repo into /work/film and installs what is missing:

```bash
mkdir -p /work/film && cd /work/film && : > all.md
for f in template template-make template-film template-check; do
  curl -fsSL "https://raw.githubusercontent.com/janwilmake/openpolsia/main/skills/edit-video/$f.md" >> all.md || exit 1
done
awk '/^## film\//{f=substr($2,6);next} /^\140\140\140/{if(on){close(f);on=0;f=""}else if(f!=""){on=1;printf "" > f} next} on{print > f}' all.md
ls film.js draw.js index.html make.py brand.py check.py && bash setup.sh
```

The first time it takes a few minutes; /work/setup.sh then does it at every start of the computer. curl gets nothing: read template.md, template-make.md, template-film.md and template-check.md with `readSkill`, and write each block under a "## film/..." heading to that file yourself, unchanged.

How it works: make.py works out the times, cuts the picture (base.mp4) and mixes the sound (mix.wav) with ffmpeg; film.js and draw.js draw everything else as a page whose every frame follows from its time; HyperFrames (Apache 2.0) turns that page into the video. The fonts are open ones from Fontsource; the sound under the voice is made here. Everything is a function of film.json: the same edit gives the same film.

Change film.json, not the code. A wish the template can't do: change draw.js or film.js in /work/film for this film only, and say so.

## film/setup.sh

```sh
#!/usr/bin/env bash
# What the film needs and this computer doesn't have yet. Safe to run again.
# /work/setup.sh calls it at every start: installed programs aren't kept.
cd "$(dirname "$0")" || exit 1
export DO_NOT_TRACK=1 HYPERFRAMES_NO_TELEMETRY=1 HYPERFRAMES_SKIP_SKILLS=1
need=""
for x in ffmpeg npm; do command -v $x > /dev/null || need="$need ${x/npm/nodejs npm}"; done
python3 -c "import numpy, PIL" 2> /dev/null || need="$need python3-numpy python3-pil"
[ -z "$need" ] || { apt-get update -qq && apt-get install -y -qq $need > /dev/null; } || exit 1
[ -f package.json ] || echo '{"private":true}' > package.json
# The computer's own command "hyperframes" brings its own browser; without it: from npm, a fixed version
if ! command -v hyperframes > /dev/null && [ ! -x node_modules/.bin/hyperframes ]; then
  command -v chromium > /dev/null || { apt-get update -qq && apt-get install -y -qq chromium > /dev/null; } || exit 1
  npm i --no-audit --no-fund --save-exact hyperframes@0.10.72 > /dev/null || exit 1
  node_modules/.bin/hyperframes telemetry disable > /dev/null
  node_modules/.bin/hyperframes browser ensure > /dev/null || exit 1
  chown root:root / && chmod 755 /  # it refuses to work while / belongs to another account
fi
# The same for "words"
command -v words > /dev/null || python3 -c "import faster_whisper" 2> /dev/null || pip install --break-system-packages -q faster-whisper==1.2.1 || exit 1
# From now on at every start
[ "$PWD" != /work/film ] || grep -qs film/setup.sh /work/setup.sh || echo "bash /work/film/setup.sh" >> /work/setup.sh
echo "The film's tools are ready."
```

## film/index.html

```html
<!doctype html><html><head><meta charset="utf-8"><title>film</title>
<link rel="stylesheet" href="fonts/fonts.css">
<style>
*{margin:0;padding:0;box-sizing:border-box}
html,body,#root{width:@w@px;height:@h@px;overflow:hidden;background:var(--paper)}
#root{position:relative}
#stage{position:absolute;left:0;top:0;transform-origin:0 0;font-family:var(--font);color:var(--ink);overflow:hidden;font-weight:700}
.abs{position:absolute;left:0;top:0}
#card,.paper{position:absolute;overflow:hidden;background:var(--card);box-shadow:0 0 0 1.5px var(--edge),0 2px 0 rgba(0,0,0,.05),0 36px 84px var(--shadow)}
#card{border-radius:52px}
#cam{position:absolute;left:0;top:0;transform-origin:0 0}
#cam video{position:absolute;left:0;top:0;width:100%;height:100%}
.mark{position:absolute;background:var(--color);opacity:.24;border-radius:10px;transform-origin:0 50%}
.cap,.say,.hook,.title{position:absolute;opacity:0;letter-spacing:-.015em;text-wrap:balance}
.cap{line-height:1.22;text-align:center}
.cap .w{display:inline-block;position:relative;padding:0 .11em;margin:0 .05em;white-space:nowrap}
.cap .w i{position:absolute;inset:.05em -.01em .03em;border-radius:.2em;opacity:0}
.cap .w b{position:relative}
.say{font-weight:400;font-style:italic;font-family:var(--slant);line-height:1.18;text-align:center;color:var(--accent)}
.paper{border-radius:56px;padding:76px 72px;opacity:0;text-align:left}
.paper .k{display:block;color:var(--accent);font-style:italic;font-weight:400;font-family:var(--slant);margin-bottom:.45em}
.tag,.paper .n{font-variant-numeric:lining-nums}
.paper .n{display:block;color:var(--accent);line-height:1;letter-spacing:-.04em;margin-bottom:.12em}
.paper .h{display:block;letter-spacing:-.025em;line-height:1.08;text-wrap:balance}
.paper .p{display:block;font-weight:400;line-height:1.35;margin-top:.7em;opacity:.86}
.tag{position:absolute;height:62px;padding:0 24px;border-radius:31px;background:var(--color);color:var(--on);font-size:37px;line-height:60px;letter-spacing:-.01em;white-space:nowrap;opacity:0}
#dot{width:34px;height:34px;border-radius:50%;background:var(--line);border:6px solid var(--paper);box-shadow:0 0 0 5px var(--line)}
#full{background:var(--color);color:var(--on);visibility:hidden}
.hook{letter-spacing:-.035em;line-height:1.06}
.hook .l{display:block;white-space:nowrap}
.hook .w{display:inline-block;margin-right:.24em;transform-origin:0 80%}
.hook .w:last-child{margin-right:0}
.title{letter-spacing:-.035em;line-height:1.05}
.title .t{display:block}
.title em{font-weight:400;font-family:var(--slant)}
.logo{display:block}
#top,#end{position:absolute;opacity:0}
#top{display:flex;align-items:center;gap:22px;letter-spacing:-.02em;white-space:nowrap}
#end{display:flex;flex-direction:column;align-items:center;text-align:center}
#end .s{letter-spacing:-.03em;line-height:1.1;text-wrap:balance}
#end .n{letter-spacing:-.02em;white-space:nowrap}
#end .a{font-weight:400;font-style:italic;font-family:var(--slant);white-space:nowrap}
</style></head><body>
<div id="root" data-composition-id="main" data-start="0" data-duration="@d@" data-width="@w@" data-height="@h@">
<div id="stage">
 <svg id="run" class="abs" fill="none"><path id="ghost" stroke-width="7" stroke-linecap="round" stroke-dasharray="1 20"/><path id="line" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/></svg>
 <div id="card"><div id="cam"><video id="v" src="base.mp4" data-start="0" data-duration="@d@" data-track-index="0" muted playsinline></video></div></div>
 <div id="texts"></div>
 <div id="dot" class="abs"></div>
 <div id="full" class="abs"><svg id="bigs" class="abs" fill="none"><path id="big" stroke-width="12" stroke-linecap="round" stroke-linejoin="round" stroke-opacity=".85"/></svg><div id="top"></div><div id="fulls"></div><div id="end"></div></div>
</div>
<audio id="a" src="mix.wav" data-start="0" data-duration="@d@" data-track-index="1"></audio>
</div>
<script src="data.js"></script><script src="film.js"></script><script src="draw.js"></script></body></html>
```

## film/draw.js

```js
// draw.js: the film at the moment t (film.js made the parts and their places)
/** How far along the line: a step per beat */
const along = (t) => B.reduce((s, b) => s + (0.97 / B.length) * p(t, b.t - 0.1, 0.9), 0.015);
const pointAt = (t) => $("#line").getPointAtLength(along(t) * len);

function draw(t) {
  const q = pointAt(t);
  $("#line").style.strokeDashoffset = len * (1 - along(t)); $("#dot").style.transform = `translate(${q.x - 17}px,${q.y - 17}px)`;
  for (const x of items) {
    const on = t >= x.a - 0.001 && t < x.b; x.e.style.opacity = 0;
    if (!on) continue;
    const u = p(t, x.a, x.d, x.ease), go = p(t, x.b - x.leave, x.leave, (v) => v * v);
    x.e.style.opacity = clamp((t - x.a) / Math.min(x.d, 0.2) + 0.001) * (1 - go);
    x.e.style.transform = `translate(${(1 - u) * (x.side || 0)}px,${(1 - u) * x.up - go * 20}px)`;
    (x.parts || []).forEach((e, i) => { const a = x.a + (x.first || 0) + i * (x.step || 0.08); e.style.opacity = clamp((t - a) / 0.2); e.style.transform = `translateY(${(1 - p(t, a, 0.44, (v) => back(v, 1.2))) * 60}px)`; });
    for (const w of x.words || []) {
      const now = clamp((t - w.a) / 0.05) * (1 - clamp((t - Math.max(w.z, w.a + 0.1)) / 0.09)), said = t >= w.a + 0.025;
      w.i.style.opacity = now; w.s.style.color = now > 0.5 ? x.colours.on : said ? x.colours.after : x.colours.soft; w.s.style.transform = `scale(${1 + 0.045 * now})`;
    }
    for (const w of x.hook || []) { const v = p(t, w.a, 0.3, (z) => back(z, 2.2)); w.s.style.color = t >= w.a ? T.on : T.onSoft; w.s.style.transform = `translateY(${(1 - v) * 12}px) scale(${mix(0.95, 1, v)})`; }
  }
  const b = B.find((x) => x.type === "clip" && t >= x.t - 0.001 && t < x.t + x.d);
  $("#card").style.opacity = 0;
  if (b) {
    const { box } = b, s = t - b.t, u = b.same ? 1 : p(s, b.fresh, 0.44, (v) => back(v, 1.1)), part = b.cuts.filter((c) => s >= c - 0.001).length;
    css($("#card"), { left: box.x, top: box.y, width: box.w, height: box.h, transform: `translateY(${(1 - u) * 90}px) scale(${mix(0.975, 1, u)})` });
    $("#card").style.opacity = b.same ? 1 : clamp((s - b.fresh) / 0.12 + 0.001);
    // The camera: a slow drift, a small punch-in at every second cut (it hides the jump), or a move to what matters
    let z = b.k * (1 + 0.035 * sine(clamp(s / b.d))) * (part % 2 ? 1.1 : 1), [fx, fy] = b.focus;
    let cx = fx * b.w, cy = fy * b.h;
    if (b.zoom) {
      const [x, y, w, h] = b.zoom, v = p(s, b.zoomAt ?? 0.7, 0.8, io3), to = clamp(Math.min(box.w / (w * b.w), box.h / (h * b.h)) * 0.94, b.k, b.k * 4);
      z = z * Math.pow(to / z, v); cx = mix(cx, (x + w / 2) * b.w, v); cy = mix(cy, (y + h / 2) * b.h, v);
    }
    const x = clamp(box.w / 2 - cx * z, box.w - b.w * z, 0), y = clamp(box.h / 2 - cy * z, box.h - b.h * z, 0);
    $("#cam").style.transform = `translate(${x}px,${y}px) scale(${z})`;
  }
  for (const x of B) (x.marks || []).forEach((e, i) => { e.style.visibility = x === b ? "visible" : "hidden"; e.style.transform = `scaleX(${p(t, x.t + (x.markAt ?? 0.7) + i * 0.3, 0.35, io3)})`; });
  for (const x of B) if (x.tagE) { const v = p(t, x.t + 0.5, 0.42, (z) => back(z, 1.8)); x.tagE.style.opacity = clamp((t - x.t - 0.5) / 0.12); x.tagE.style.transform = `translateY(${(1 - v) * 40}px) scale(${mix(0.5, 1, v)})`; }
  const r = runs.find((x) => t >= x.a - 0.12 && t < x.b + 0.34), full = $("#full"), R = Math.hypot(W, H);
  full.style.visibility = r ? "visible" : "hidden";
  if (r) {
    const open = r.a <= 0 ? 1 : p(t, r.a - 0.12, 0.5, io3), shut = r.b >= F.dur - 0.01 ? 0 : p(t, r.b - 0.08, 0.42, io3);
    full.style.clipPath = open === 1 && shut === 0 ? "none" : `circle(${R * open * (1 - shut)}px at ${q.x}px ${q.y}px)`;
    $("#big").style.strokeDashoffset = bigLen * (1 - mix(r.a <= 0 ? 0.16 : 0, 1, p(t, r.a, Math.min(2.6, r.b - r.a), io3)));
  }
}
/** make.py check: every text that is fully on at t, where it is (in the film's own pixels) and in which colours */
window.probe = (times) => times.map((t) => {
  draw(t);
  const full = $("#full").style.visibility === "visible" && $("#full").style.clipPath === "none", found = [];
  const see = (e, name) => {
    // (what is drawn: the pieces with letters in them)
    const k = 1 / F.scale, leaves = [e, ...e.querySelectorAll("*")].filter((x) => [...x.childNodes].some((n) => n.nodeType === 3 && n.data.trim()));
    const rs = leaves.map((x) => { const g = document.createRange(); g.selectNodeContents(x); return g.getBoundingClientRect(); });
    if (!rs.length) return;
    const box = [Math.min(...rs.map((r) => r.left)), Math.min(...rs.map((r) => r.top)), Math.max(...rs.map((r) => r.right)), Math.max(...rs.map((r) => r.bottom))].map((v) => Math.round(v * k));
    found.push({ name, text: leaves.map((x) => x.textContent.trim()).join(" "), box, px: Math.round(Math.min(...leaves.map((x) => parseFloat(getComputedStyle(x).fontSize)))), over: e.scrollWidth > e.clientWidth * 1.03 + 2 });
  };
  for (const x of items) if (+x.e.style.opacity > 0.9 && !!x.e.closest("#full") === full) see(x.e, x.e.className || x.e.id);
  if (!full) for (const b of B) if (b.tagE && +b.tagE.style.opacity > 0.9) see(b.tagE, "tag");
  return { t, full, found, card: +$("#card").style.opacity > 0.9 && !full ? [...["left", "top", "width", "height"].map((k) => Math.round(parseFloat($("#card").style[k])))] : null };
});
const root = document.documentElement;
root.lang = F.language;
for (const k of ["paper", "ink", "color", "on", "accent", "line", "card", "edge", "shadow"]) root.style.setProperty("--" + k, T[k]);
root.style.setProperty("--font", F.fonts.main); root.style.setProperty("--slant", F.fonts.slant);
const ready = (async () => {
  const text = JSON.stringify(F.beats) + JSON.stringify(F.brand) + F.marks.join("");
  await Promise.all([`700 40px ${F.fonts.main}`, `400 40px ${F.fonts.main}`, `italic 400 40px ${F.fonts.slant}`].map((f) => document.fonts.load(f, text).catch(() => {})));
  await readLogo(); build(); draw(0);
  window.addEventListener("hf-seek", (e) => draw(e.detail.time));
  if (location.hash.startsWith("#probe=")) { const e = el("", document.body, "pre"); e.id = "probe"; e.textContent = "PROBE" + JSON.stringify({ safe: S.safe, logo: F.logo && F.logo.how, at: window.probe(JSON.parse(decodeURIComponent(location.hash.slice(7)))) }) + "EBORP"; }
})();
((window.__hf ||= {}).buildReady ||= {}).film = ready;
```

## film/brand.py

```python
# brand.py: any brand's colours and font, always readable
import colorsys, os, re, shutil, subprocess, sys

def rgb(h):
    h = h.strip().lstrip("#")
    h = "".join(c * 2 for c in h) if len(h) == 3 else h[:6]
    if not re.fullmatch("[0-9a-fA-F]{6}", h):
        sys.exit("A colour is written like #2f5d46, not " + h)
    return [int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)]
def hexa(c):
    return "#" + "".join("%02x" % round(min(1, max(0, x)) * 255) for x in c)
def blend(a, b, u):
    return hexa([x + (y - x) * u for x, y in zip(rgb(a), rgb(b))])
def light(h):
    return sum(k * (c / 12.92 if c <= .03928 else ((c + .055) / 1.055) ** 2.4) for k, c in zip((.2126, .7152, .0722), rgb(h)))
def contrast(a, b):
    a, b = light(a), light(b)
    return (max(a, b) + .05) / (min(a, b) + .05)
def theme(b):
    color = hexa(rgb(b.get("color") or "#2f5d46"))
    dark = light(b["paper"]) < .2 if b.get("paper") else b.get("mode") == "dark"
    paper = hexa(rgb(b["paper"])) if b.get("paper") else blend("#0e0f13" if dark else "#f8f6f1", color, .07 if dark else .025)
    ink = hexa(rgb(b["ink"])) if b.get("ink") else ("#f6f4ee" if dark else "#14130f")
    if contrast(ink, paper) < 7:
        ink = max(("#f6f4ee", "#14130f"), key=lambda c: contrast(c, paper))
    if contrast(color, paper) < 1.3:  # a white brand on white: its text colour carries it
        color = ink
    on = max((paper, ink), key=lambda c: contrast(c, color))
    if contrast(on, color) < 4.5:
        on = max(("#ffffff", "#000000"), key=lambda c: contrast(c, color))
    # The brand's colour as a text colour: a little lighter or darker if needed; too far from the brand: the ink
    h, l, s = colorsys.rgb_to_hls(*rgb(color)); accent = color; step = .01 if dark else -.01; far = 0
    card = blend(paper, "#ffffff", .06 if dark else .85); weak = lambda: min(contrast(accent, paper), contrast(accent, card)) < 4.6
    while weak() and 0 < l + step < 1:
        l += step; far += 1; accent = hexa(colorsys.hls_to_rgb(h, l, s))
    if far > 24 or weak():
        accent = ink
    return {"paper": paper, "ink": ink, "color": color, "on": on, "accent": accent, "line": color if contrast(color, paper) >= 2 else accent,
        "soft": blend(paper, ink, .32), "onSoft": blend(color, on, .46), "card": card, "cover": blend(paper, ink, .2),
        "edge": "rgba(255,255,255,.10)" if dark else "rgba(20,19,15,.05)", "shadow": "rgba(0,0,0,.55)" if dark else "rgba(20,19,15,.16)"}

# ---- fonts: open ones only, from Fontsource (npm), with every script they have
def fonts(b, home):
    to = os.path.join(home, "out", "fonts"); os.makedirs(to, exist_ok=True); css, got = "", {}
    for name in dict.fromkeys([b.get("font") or "Gelasio", "Gelasio"]):
        slug = re.sub("[^a-z0-9]+", "-", name.lower()).strip("-")
        for scope in ("@fontsource-variable", "@fontsource"):
            pack = os.path.join(home, "node_modules", scope, slug)
            if not os.path.isdir(pack):
                subprocess.run(["npm", "i", "--no-audit", "--no-fund", "--ignore-scripts", "--save-exact", scope + "/" + slug], cwd=home, stdin=subprocess.DEVNULL, capture_output=True)
            if os.path.isdir(pack):
                break
        else:
            print('No open font "%s" came from npm: another one instead.' % name); continue
        files = [f for f in (("index.css", "wght-italic.css") if "variable" in scope else ("400.css", "700.css", "400-italic.css")) if os.path.isfile(os.path.join(pack, f))]
        text = "".join(open(os.path.join(pack, f), encoding="utf-8").read() for f in files)
        shutil.copytree(os.path.join(pack, "files"), os.path.join(to, slug), dirs_exist_ok=True)
        css += text.replace("./files/", "./" + slug + "/")
        got[name] = ("'%s'" % re.search(r"font-family: '([^']+)'", text).group(1), any("italic" in f for f in files))
    with open(os.path.join(to, "fonts.css"), "w", encoding="utf-8") as f:
        f.write(css)
    rest = "'Noto Serif','Noto Sans','Noto Color Emoji',serif"
    got.setdefault("Gelasio", ("'Gelasio'", True))  # (npm is away: the computer's own)
    main, slanted = got.get(b.get("font") or "Gelasio") or got["Gelasio"]
    base = got["Gelasio"][0]
    return {"main": ",".join(dict.fromkeys([main, base])) + "," + rest, "slant": ",".join(dict.fromkeys([main if slanted else base, base])) + "," + rest}
```
