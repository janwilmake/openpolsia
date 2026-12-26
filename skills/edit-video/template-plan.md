# The template: the times (plan.py) and the page (index.html)

## film/plan.py

```python
# plan.py: film.json's times in the clips become times in the film (make.py and check.py use it)
import json, os, re, subprocess, sys
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
OUT, SR = os.path.join(HERE, "out"), 48000
SIZES = {"vertical": (1080, 1920), "square": (1080, 1080), "wide": (1920, 1080)}

def run(*c, **k):
    r = subprocess.run([str(x) for x in c], stdin=subprocess.DEVNULL, capture_output=True, **k)
    if r.returncode:
        sys.exit("%s failed:\n%s" % (c[0], (r.stderr or r.stdout).decode("utf-8", "replace")[-1500:]))
    return r
def probe(path):
    if not os.path.isfile(path):
        sys.exit("There is no file " + path)
    return json.loads(run("ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", os.path.abspath(path)).stdout)
def has(path, kind):
    return any(s["codec_type"] == kind for s in probe(path)["streams"])
def picture(path):
    s = [x for x in probe(path)["streams"] if x["codec_type"] == "video"]
    if not s:
        sys.exit("There is no picture in " + path)
    return s[0]
CLOCK = "aresample=%d:async=1:first_pts=0"  # sound that starts later than the picture, or has a gap, gets its silence
def pcm(path, more="", rate=SR):
    """The sound of a file on the picture's clock"""
    return np.frombuffer(run("ffmpeg", "-v", "error", "-i", os.path.abspath(path), "-vn", "-af", CLOCK % rate + more, "-f", "f32le", "-ac", "1", "-ar", rate, "-").stdout, np.float32)

loud = {}
def audible(path):
    """Is there anything to hear in it? (a screen is often recorded without sound, or with a silent track)"""
    if path not in loud:
        loud[path] = has(path, "audio") and float(np.abs(pcm(path, rate=8000)).max(initial=0)) > .01
    return loud[path]

heard = {}
def said(clip, a, b, fix):
    """The words of clip between a and b"""
    if clip not in heard:
        p = os.path.join(HERE, clip + ".json")
        got = json.load(open(p, encoding="utf-8")) if os.path.isfile(p) else {"words": []}
        if "until" in got:
            sys.exit("The words of %s aren't finished: run the same words command again." % clip)
        heard[clip] = got["words"]
    return [(fix.get(w["word"].strip(), w["word"].strip()), w["start"], w["end"]) for w in heard[clip] if a - .02 <= (w["start"] + w["end"]) / 2 <= b + .02 and fix.get(w["word"].strip(), w["word"].strip())]
def snap(clip, a, b, fix):
    """a to b on whole words, with a little air and never a piece of a neighbour"""
    ws = said(clip, a, b, fix)
    if not ws:
        return a, b, ws
    # (also a word that is left out of the captions: it is heard)
    every = heard[clip]; mine = said(clip, a, b, {}); first, last = mine[0][1], mine[-1][2]
    before = max([w["end"] for w in every if w["end"] <= first + .01 and w["start"] < first] or [0])
    after = min([w["start"] for w in every if w["start"] >= last - .01] or [1e9])
    return max(0, first - .12, min(before + .02, first)), min(last + .15, max(after - .02, last)), ws
def phrases(ws, most):
    """Captions: a new one at a pause or the end of a sentence; a long sentence in about equal
    parts, rather after a comma or a breath than after a short word (the, of, und)"""
    said, out, size = [], [], lambda l: sum(len(w[0]) + 1 for w in l) - 1
    for w in ws:
        if not said or w[1] - said[-1][-1][2] > .5 or re.search(r"[.!?\u2026]$", said[-1][-1][0]):
            said.append([])
        said[-1].append(w)
    for l in said:
        n = len(l); each = size(l) / -(-size(l) // most); best = [(0, 0)] + [(1e9, 0)] * n
        for z in range(1, n + 1):
            for a in range(z):
                part = l[a:z]; cost = best[a][0] + ((size(part) - each) / each) ** 2 + max(0, size(part) - most) * .05
                if z < n:
                    end = part[-1][0]; cost += -.35 if re.search(r"[,;:]$", end) else .15 if len(end) < 4 else 0
                    cost -= min(.2, max(0, l[z][1] - part[-1][2]))
                if cost < best[z][0]:
                    best[z] = (cost, a)
        cut, z = [], n
        while z:
            cut.insert(0, l[best[z][1]:z]); z = best[z][1]
        out += cut
    return out
def lit(text, em, ws, t):
    """The words of a title with the moment each lights up: when it is said, else one after another"""
    plain = lambda s: re.sub(r"[\W_]+", "", s.lower()); said = [(plain(p), a) for w, a, _ in ws for p in w.split()]
    out = [[w, None, e] for s, e in ((text, 0), (em, 1)) for w in str(s or "").split()]; mine = [plain(w[0]) for w in out]
    same = len(said) > 0 and sum(p in mine for p, _ in said) >= .6 * len(said); at = t + .1
    for i, w in enumerate(out):
        hit = next((k for k, (p, a) in enumerate(said) if same and p == mine[i] and a >= at - .11), None)
        w[1] = at = round(said[hit][1] if hit is not None else at + (.07 if i else 0), 3)
    # (some of its words, but not said so: they would stand there twice)
    twice = [] if same else sorted({m for m in mine if len(m) > 3} & {p for p, _ in said})
    return out, same, twice if len(twice) > 1 else []
def blocks(ms):
    """Marks that touch (the lines of one headline) are one even block"""
    out = []
    for x, y, w, h in sorted(ms, key=lambda m: m[1]):
        q = out[-1] if out else None
        if q and y <= q[1] + q[3] + .012 and x < q[0] + q[2] and q[0] < x + w:
            r, d = max(q[0] + q[2], x + w), max(q[1] + q[3], y + h); q[0] = min(q[0], x); q[2] = r - q[0]; q[3] = d - q[1]
        else:
            out.append([x, y, w, h])
    return out

def rows(path, at, box):
    """Where the lines of text in this box end, and the box after a little air, both from its top in parts of the picture's height: an answer comes in line by line"""
    s = picture(path); W, H = int(s["width"]), int(s["height"]); w, own, air = int(box[2] * W) // 2 * 2, int(box[3] * H), int(.012 * H)
    h = min(own + air, H - int(box[1] * H)) // 2 * 2  # (a little more: is a line cut there, or does the next one begin?)
    g = np.frombuffer(run("ffmpeg", "-v", "error", "-ss", "%.3f" % at, "-i", os.path.abspath(path), "-frames:v", "1", "-vf", "crop=%d:%d:%d:%d,format=gray" % (w, h, int(box[0] * W), int(box[1] * H)), "-f", "rawvideo", "-").stdout, np.uint8)[:w * h].reshape(-1, w).astype(int)
    ink = np.abs(np.diff(g, axis=1)) > 28; ink = ink[:, ink.mean(0) < .85].sum(1) > 1; out, since = [], None  # (without a border that runs along the whole box)
    for y in range(len(ink) + 1):
        if y < len(ink) and ink[y]:
            since = y if since is None else since
        elif since is not None:
            out.append([since, y]); since = None
    # Only a dot or accent close to its letters belongs to that line; any other piece is one of its own, however low ("...")
    size = .35 * float(np.median([b - a for a, b in out if b - a > 5] or [0])); lines = []
    for a, b in out:
        if lines and a - lines[-1][1] < size and min(b - a, lines[-1][1] - lines[-1][0]) < size:
            lines[-1][1] = b
        else:
            lines.append([a, b])
    mine = [l for l in lines if l[0] < own - 2]; after = [a for a, _ in lines[len(mine):]]
    if not mine:
        return [], 0
    end = min([mine[-1][1] + air] + [(mine[-1][1] + a) / 2 for a in after])
    return [min(end, b + .006 * w) / H for _, b in mine], end / H
def chat(b, bad):
    """A question by voice and its answer in text: first the words large over their bubble, then the answer line by line, then the quote"""
    q, a = b.get("bubble"), b.get("answer")
    if not (b.get("clip") and "from" in b and "to" in b and "at" in b and q and a and len(q) == len(a) == 4 and a[1] >= q[1]):
        bad("needs clip, from and to (the question as it is said), at (a moment when bubble and answer are both there), bubble and answer (boxes, the answer lower)")
    n = len(str(b.get("quote", "")).split())
    if n > 9:
        bad("a quote of %d words can't be read in 2.5 s: at most 9" % n)
    ends, high = rows(os.path.join(HERE, b["clip"]), b["at"], a); lines = len(ends)
    if not lines:
        bad("nothing stands in the answer's box at %s s" % b["at"])
    if lines > 12:
        ends = [high * k / 6 for k in range(1, 7)]
    # (what is empty under the last line falls off)
    x = max(0, min(q[0], a[0]) - .015); w = min(1, max(q[0] + q[2], a[0] + a[2]) + .015) - x; y = max(0, q[1] - .006); end = min(1, a[1] + high); low = min(a[1], q[1] + q[3] + .006)
    same = {"clip": b["clip"], "from": b["at"], "to": b["at"] + .1, "still": True, "mute": True, **{k: b[k] for k in ("tag", "hide", "spelling") if k in b}}
    ends = [low - y] + [a[1] - y + r for r in ends]; ends[-1] = end - y
    step = min(.2, .9 / (len(ends) - 1)); say = round(.3 + .7 * step * (len(ends) - 1), 2)
    more = {k: b[k] for k in ("mark", "quote", "label") if k in b}
    return [dict(same, type="clip", ask=True, crop=[x, y, w, low - y], voice=b.get("voice") or {"clip": b["clip"], "from": b["from"], "to": b["to"]}),
        dict(same, type="clip", crop=[x, y, w, end - y], grow=[e / (end - y) for e in ends], step=step, lines=lines, sayAt=say, markAt=say, seconds=b.get("seconds") or round(min(2.6, max(1.7, say + .45 + .19 * n)), 2), **more)]

def plan(E):
    W, H = SIZES.get(E.get("size", "vertical")) or sys.exit("size is vertical, square or wide")
    t, beats, voice, pics = 0.0, [], [], []
    def stop(n, kind):
        def bad(why):
            sys.exit("Beat %d (%s): %s" % (n, kind, why))
        return bad
    every = [(n, x) for n, b in enumerate(E["beats"], 1) for x in (chat(b, stop(n, "chat")) if b.get("type") == "chat" else [b])]
    for n, b in every:
        kind, fix = b.get("type", "clip"), {**(E.get("spelling") or {}), **(b.get("spelling") or {})}; bad = stop(n, kind)
        if kind not in ("hook", "title", "clip", "card", "end"):
            bad("type is hook, title, clip, chat, card or end")
        def parts(x):
            ps = x.get("parts") or ([[x["from"], x["to"]]] if "from" in x and "to" in x else [])
            for a, z in ps:
                if not 0 <= a < z:
                    bad("from %s to %s isn't a piece of a clip" % (a, z))
            return ps
        o = {k: b[k] for k in ("kicker", "title", "number", "text", "quote", "label", "tag", "sayAt", "zoomAt", "markAt", "ask", "grow", "step", "lines") if k in b}
        clip, speed, v = b.get("clip"), float(b.get("speed", 1)), b.get("voice")
        talks = speed == 1 and not b.get("mute") and not v
        own = [snap(clip, a, z, fix) if talks else (a, z, []) for a, z in parts(b)] if clip else []
        # Speech: the clip's own (the picture and the voice stay together), or another piece under it ("voice")
        spoken = [(v.get("clip", clip),) + snap(v.get("clip", clip), a, z, fix) for a, z in parts(v)] if v else [(clip,) + x for x in own if talks]
        at, ws = b.get("voiceAt", 0), []
        for c, a, z, w in spoken:
            if audible(os.path.join(HERE, c)):
                voice.append({"clip": c, "t": t + at, "a": a, "b": z})
            ws += [(x, t + at + s - a, t + at + e - a) for x, s, e in w]
            at += z - a
        at = at if spoken else 0; seen = own and has(os.path.join(HERE, clip), "video") and not b.get("full") and kind != "end"
        shown = sum(z - a for a, z, _ in own) / speed if seen else 0
        text = " ".join(str(b.get(k, "")) for k in ("quote", "label", "kicker", "title", "number", "text", "accent")).split()
        read = .9 + .27 * len(text) + (b.get("sayAt", .45) if b.get("quote") or b.get("label") else 0) if text else 0
        if kind == "end":
            d = max(3.2, at, float(b.get("seconds") or 0))  # (the address has to be readable for 2.5 seconds)
        elif kind == "title":
            d = max(at, shown, min(2.2, max(1.5, .55 + .23 * len(text))))
        else:
            d = max(at, shown, read if spoken or kind == "clip" else min(read, 2.6), .6 + .24 * len(text) if kind == "hook" and not ws else 1.0)
        d = float(b.get("seconds") or d) if kind != "end" else d
        if kind == "clip" and not seen:
            bad("needs clip, from and to (or parts)")
        if seen:
            s = picture(os.path.join(HERE, clip)); sw, sh = int(s["width"]), int(s["height"])
            box = lambda r: r if len(r) == 4 and all(0 <= x <= 1 for x in r) and r[2] > 0 and r[3] > 0 and r[0] + r[2] <= 1.001 and r[1] + r[3] <= 1.001 else bad("a box is [x, y, width, height] in parts of the picture (0 to 1), not %s" % (r,))
            x, y, w, h = box(b.get("crop") or [0, 0, 1, 1]); f = b.get("focus") or [x + w * .5, y + h * .4]
            inside = lambda r: [(r[0] - x) / w, (r[1] - y) / h] + ([r[2] / w, r[3] / h] if len(r) == 4 else [])
            if len(f) == 4:
                o["keep"] = inside(box(f)); f = [f[0] + f[2] / 2, f[1] + f[3] / 2]
            if not b.get("crop") and not b.get("focus") and sh > 1.9 * sw:
                bad("a phone's screen is too small to read whole: give crop, the piece it is about (is it a person: focus, a box around the head)")
            if b.get("still"):
                shown = d
            k = min(1920 / (w * sw), 1920 / (h * sh), 1.5)
            o.update(w=round(w * sw * k), h=round(h * sh * k), whole=bool(b.get("crop")), focus=inside(f), cuts=[], shown=round(shown, 3), mark=blocks([inside(box(m)) for m in b.get("mark") or []]))
            if b.get("zoom"):
                o["zoom"] = inside(box(b["zoom"])); near = .94 / max(o["zoom"][2:])
                if near < 1.15:
                    bad("zoom goes %.2f times closer, which nobody sees: a box of at most 0.8 of the %s's width and height, or leave it out" % (max(1, near), "crop" if b.get("crop") else "picture"))
            i = 0
            for a, z, _ in own:
                if i:
                    o["cuts"].append(round(i, 3))
                pics.append({"clip": clip, "t": t + i, "a": a, "b": z, "speed": speed, "crop": [x * sw, y * sh, w * sw, h * sh], "to": [o["w"], o["h"]], "hide": [[r[0] * sw, r[1] * sh, r[2] * sw, r[3] * sh] for r in (box(m) for m in b.get("hide") or [])]})
                i += (z - a) / speed
        if kind == "hook":
            o["words"] = [[p, round(a + (e - a) * i / len(x.split()), 3), 0] for x, a, e in ws for i, p in enumerate(x.split())] or lit(b.get("text") or bad("needs clip, from and to, or text"), "", [], t)[0]
        else:
            # Words that are on the screen already aren't captions too: they light up there
            words, same, o["twice"] = lit(b.get("text"), b.get("accent"), ws, t) if kind == "title" else (None,) + (lit(" ".join(text), "", ws, t)[1:] if text and kind == "card" else (False, []))
            if words is not None:
                o["words"] = words or bad("needs text or accent")
            if b.get("ask"):  # (a question by voice: its words large, lit as they are said)
                if not 0 < len(ws) <= 12:
                    bad("the question has %d words: at most 12, so from and to around the part that asks" % len(ws) if ws else "no words between from and to: has the words command run on this clip?")
                o["words"] = [[x, round(a, 3), 0] for x, a, _ in ws]
            ps = phrases(ws, 26 if W > H else 31) if ws and not same and not b.get("ask") else []
            o["caps"] = [{"a": max(t, p[0][1] - .06), "b": min(t + d, ps[i + 1][0][1] - .06 if i + 1 < len(ps) else 1e9, p[-1][2] + .9), "words": [[x, round(a, 3), round(z, 3)] for x, a, z in p]} for i, p in enumerate(ps)]
        o.update(type=kind, t=round(t, 3), d=round(d, 3)); beats.append(o); t += d
    fps = int(E.get("fps", 30)); dur = round(round(t * fps) / fps, 3)
    if beats[-1]["type"] == "end":
        beats[-1]["d"] = round(dur - beats[-1]["t"], 3)
    return {"W": W, "H": H, "fps": fps, "dur": dur, "beats": beats, "voice": voice, "pics": pics, "base": [max([p["to"][0] for p in pics] + [320]) // 2 * 2 + 2, max([p["to"][1] for p in pics] + [320]) // 2 * 2 + 2]}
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
#cam{position:absolute;left:0;top:0;transform-origin:0 0}
#cam video{position:absolute;left:0;top:0;width:100%;height:100%}
.mark{position:absolute;background:var(--color);opacity:.24;border-radius:10px;transform-origin:0 50%}
.veil{position:absolute;inset:0;opacity:0}
.motif{position:absolute;left:0;top:0;width:100%;height:100%;overflow:visible}
.cap,.say,.hook{position:absolute;opacity:0;letter-spacing:-.015em}
.cap{line-height:1.22;text-wrap:balance}
.cap .w{display:inline-block;position:relative;padding:0 .12em;margin:0 .04em;white-space:nowrap}
.cap .w i{position:absolute;inset:.06em 0 .02em;border-radius:.18em;opacity:0}
.cap .w b{position:relative}
.say{font-weight:400;font-style:italic;font-family:var(--slant);line-height:1.18;text-wrap:balance}
.paper{border-radius:52px;opacity:0;text-align:left}
.paper .k{display:block;color:var(--accent);font-style:italic;font-weight:400;font-family:var(--slant);margin-bottom:.5em}
.tag,.paper .n{font-variant-numeric:lining-nums}
.paper .n{display:block;color:var(--accent);line-height:1;letter-spacing:-.04em;margin-bottom:.1em;white-space:nowrap}
.paper .h{display:block;letter-spacing:-.025em}
.paper .p{display:block;font-weight:400;line-height:1.35;margin-top:.7em;opacity:.86;text-wrap:balance}
.tag{position:absolute;height:66px;padding:0 26px;border-radius:33px;background:var(--color);color:var(--on);font-size:39px;line-height:64px;letter-spacing:-.01em;white-space:nowrap;opacity:0;box-shadow:0 0 0 5px var(--paper)}
#dot{width:34px;height:34px;border-radius:50%;background:var(--line);border:6px solid var(--paper);box-shadow:0 0 0 5px var(--line)}
#full,#ground{background:var(--color);color:var(--on);visibility:hidden}
.hook{letter-spacing:-.035em}
.l{display:block;white-space:nowrap}
.w{display:inline-block;transform-origin:0 80%}
.cap .w{transform-origin:50% 60%}
.em{font-weight:400;font-style:italic;font-family:var(--slant)}
.sign{display:flex;align-items:center;gap:.36em;letter-spacing:-.02em;white-space:nowrap;color:inherit}
.logo{display:block}
#end{position:absolute;opacity:0;display:flex;flex-direction:column;align-items:center;text-align:center}
#end .s{letter-spacing:-.03em}
#end .n{letter-spacing:-.02em;white-space:nowrap}
#end .a{font-weight:400;font-style:italic;font-family:var(--slant);white-space:nowrap}
</style></head><body>
<div id="root" data-composition-id="main" data-start="0" data-duration="@d@" data-width="@w@" data-height="@h@">
<div id="stage">
 <svg id="run" class="abs" fill="none"><path id="ghost" stroke-width="7" stroke-linecap="round" stroke-dasharray="1 20"/><path id="line" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/></svg>
 <div id="ground" class="abs"></div>
 <div id="card"><div id="cam"><video id="v" src="base.mp4" data-start="0" data-duration="@d@" data-track-index="0" muted playsinline></video></div></div>
 <div id="texts"></div>
 <div id="dot" class="abs"></div>
 <div id="full" class="abs"><svg id="bigs" class="abs" fill="none"><path id="big" stroke-width="12" stroke-linecap="round" stroke-linejoin="round" stroke-opacity=".85"/></svg><div id="fulls"></div><div id="end"></div></div>
</div>
</div>
<script src="data.js"></script><script src="parts.js"></script><script src="film.js"></script><script src="draw.js"></script></body></html>
```
