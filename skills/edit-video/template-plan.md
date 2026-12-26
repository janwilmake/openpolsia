# The template: the times (plan.py)

## film/plan.py

```python
# plan.py: film.json's times in the clips become times in the film (make.py and check.py use it)
import json, math, os, re, subprocess, sys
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

def around(g, box):
    """The colour next to a box in a picture (rows, columns, colours): what hide covers it with"""
    x, y, w, h = (int(round(v)) for v in box); e = max(3, g.shape[1] // 200); y0, x0 = max(0, y - e), max(0, x - e); ring = np.ones(g.shape[:2], bool); ring[max(0, y):y + h, max(0, x):x + w] = False
    part = np.s_[y0:y + h + e, x0:x + w + e]; near = g[part][ring[part]]
    return np.median(near if len(near) else g.reshape(-1, *g.shape[2:]), axis=0)
def covered(g, boxes):
    """The picture as the film has it: without what hide covers"""
    g = g.copy()
    for b in boxes:
        x, y, w, h = b; g[max(0, int(y)):max(0, int(math.ceil(y + h))), max(0, int(x)):max(0, int(math.ceil(x + w)))] = around(g, b)
    return g
def rows(path, at, box, hide=()):
    """Where the lines of text in this box end, and the box after a little air, both from its top in parts of the picture's height: an answer comes in line by line"""
    s = picture(path); W, H = int(s["width"]), int(s["height"]); w, own, air = int(box[2] * W) // 2 * 2, int(box[3] * H), int(.012 * H)
    h = min(own + air, H - int(box[1] * H)) // 2 * 2  # (a little more: is a line cut there, or does the next one begin?)
    g = np.frombuffer(run("ffmpeg", "-v", "error", "-ss", "%.3f" % at, "-i", os.path.abspath(path), "-frames:v", "1", "-vf", "crop=%d:%d:%d:%d,format=gray" % (w, h, int(box[0] * W), int(box[1] * H)), "-f", "rawvideo", "-").stdout, np.uint8)[:w * h].reshape(-1, w).astype(int)
    g = covered(g, [[r[0] * W - int(box[0] * W), r[1] * H - int(box[1] * H), r[2] * W, r[3] * H] for r in hide])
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
        bad("a quote of %d words is too long to read: at most 9" % n)
    ends, high = rows(os.path.join(HERE, b["clip"]), b["at"], a, b.get("hide") or []); lines = len(ends)
    if not lines:
        bad("nothing stands in the answer's box at %s s" % b["at"])
    if lines > 12:
        ends = [high * k / 6 for k in range(1, 7)]
    # (what is empty under the last line falls off)
    x = max(0, min(q[0], a[0]) - .015); w = min(1, max(q[0] + q[2], a[0] + a[2]) + .015) - x; y = max(0, q[1] - .006); end = min(1, a[1] + high); low = min(a[1], q[1] + q[3] + .006)
    same = {"clip": b["clip"], "from": b["at"], "to": b["at"] + .1, "still": True, "mute": True, **{k: b[k] for k in ("tag", "hide", "spelling") if k in b}}
    ends = [low - y] + [a[1] - y + r for r in ends]; ends[-1] = end - y
    step = min(.2, .9 / (len(ends) - 1)); say = round(.3 + .7 * step * (len(ends) - 1), 2)
    more = {k: b[k] for k in ("mark", "quote", "label") if k in b}; n = len(str(b.get("quote") or b.get("label") or "").split())
    read = round(max(1.7, say + .3 + .22 * n + .2 * (min(lines, 6) - 1)), 2)  # to read the quote and to look over the lines
    return [dict(same, type="clip", ask=True, crop=[x, y, w, low - y], voice=b.get("voice") or {"clip": b["clip"], "from": b["from"], "to": b["to"]}),
        dict(same, type="clip", crop=[x, y, w, end - y], grow=[e / (end - y) for e in ends], step=step, lines=lines, sayAt=say, markAt=say, read=read, seconds=b.get("seconds") or read, **more)]

def plan(E):
    W, H = SIZES.get(E.get("size", "vertical")) or sys.exit("size is vertical, square or wide")
    t, beats, voice, pics, fps = 0.0, [], [], [], int(E.get("fps", 30))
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
        o = {k: b[k] for k in ("kicker", "title", "number", "text", "quote", "label", "tag", "sayAt", "zoomAt", "markAt", "ask", "grow", "step", "lines", "read", "fill") if k in b}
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
        d = math.ceil(d * fps - .01) / fps  # (every beat and cut is on a whole frame, here only: the picture and the page change in the same one)
        if kind == "clip" and not seen:
            bad("needs clip, from and to (or parts)")
        if seen:
            s = picture(os.path.join(HERE, clip)); sw, sh = int(s["width"]), int(s["height"])
            box = lambda r: r if len(r) == 4 and all(0 <= x <= 1 for x in r) and r[2] > 0 and r[3] > 0 and r[0] + r[2] <= 1.001 and r[1] + r[3] <= 1.001 else bad("a box is [x, y, width, height] in parts of the picture (0 to 1), not %s" % (r,))
            x, y, w, h = box(b.get("crop") or [0, 0, 1, 1]); f = b.get("focus") or [x + w * .5, y + h * .4]
            inside = lambda r: [(r[0] - x) / w, (r[1] - y) / h] + ([r[2] / w, r[3] / h] if len(r) == 4 else [])
            if len(f) == 4:
                o["keep"] = inside(box(f)); f = [f[0] + f[2] / 2, f[1] + f[3] / 2]
            if not b.get("crop") and not b.get("fill") and len(b.get("focus") or []) != 4 and sh > 1.9 * sw:
                bad("a phone's screen is too small to read whole: give crop, the piece it is about: it stands there whole, the words under it. May a site fill the picture, with its top and foot cut off and the words over it: fill true. (Is it a person: focus, a box around the head)")
            if b.get("still"):
                shown = d
            k = min(1920 / (w * sw), 1920 / (h * sh), 1.5)
            o.update(w=round(w * sw * k), h=round(h * sh * k), whole=bool(b.get("crop")) and not b.get("fill"), focus=inside(f), cuts=[], shown=round(shown, 3), mark=blocks([inside(box(m)) for m in b.get("mark") or []]))
            if not o["whole"] and "keep" not in o:
                # A screen that fills the picture: a camera that comes closer would cut its letters at the sides
                from edges import cut, grey
                o["calm"] = any(cut(covered(grey(os.path.join(HERE, clip), a + .03), [[r[0] * sw, r[1] * sh, r[2] * sw, r[3] * sh] for r in b.get("hide") or []]), ((x + .05 * w) * sw, y * sh, (x + .95 * w) * sw, (y + h) * sh), .16, ("left", "right")) for a, z, _ in own)
            if b.get("zoom"):
                o["zoom"] = inside(box(b["zoom"])); near = .94 / max(o["zoom"][2:])
                if near < 1.15:
                    bad("zoom goes %.2f times closer, which nobody sees: a box of at most 0.8 of the %s's width and height, or leave it out" % (max(1, near), "crop" if b.get("crop") else "picture"))
            i = 0
            for a, z, _ in own:
                cut = round(i * fps) / fps
                if i:
                    o["cuts"].append(cut)
                pics.append({"clip": clip, "t": t + cut, "a": a, "b": z, "speed": speed, "crop": [x * sw, y * sh, w * sw, h * sh], "to": [o["w"], o["h"]], "hide": [[r[0] * sw, r[1] * sh, r[2] * sw, r[3] * sh] for r in (box(m) for m in b.get("hide") or [])]})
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
        o.update(type=kind, t=t, d=d); beats.append(o); t = round((t + d) * fps) / fps
    return {"W": W, "H": H, "fps": fps, "dur": round(t, 3), "beats": beats, "voice": voice, "pics": pics, "base": [max([p["to"][0] for p in pics] + [320]) // 2 * 2 + 2, max([p["to"][1] for p in pics] + [320]) // 2 * 2 + 2]}
```
