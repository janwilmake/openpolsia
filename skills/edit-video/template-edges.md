# The template: letters cut by an edge, what hide covers, a wrong frame (edges.py) and the page (index.html)

## film/edges.py

```python
# edges.py: does the edge of a crop, a chat's box or a zoom go through letters, does what hide covers stand still, is there a wrong frame at a cut? (make.py and check.py ask it)
import os
import numpy as np
import plan as M

def strokes(row, wide):
    """Pieces of letters on a row of pixels: thin, and the ground is the same on both sides. [first, last, ground]"""
    d = np.diff(row); at = np.flatnonzero(np.abs(d) > 14); jumps = []
    for i in at:
        if jumps and i - jumps[-1][1] <= 1 and (d[i] > 0) == (jumps[-1][2] > 0):
            jumps[-1][1] = i; jumps[-1][2] += d[i]
        else:
            jumps.append([i, i, d[i]])
    jumps = [j for j in jumps if abs(j[2]) > 45]; out = []
    for p, q in zip(jumps, jumps[1:]):
        if p[2] * q[2] < 0 and q[1] - p[0] <= wide and abs(row[p[0]] - row[q[1] + 1]) < 14:
            out.append((p[0], q[1], row[p[0]]))
    m = np.median(row); ground = min((s[2] for s in out), key=lambda v: abs(v - m)) if out else 0  # (not the light between two letters)
    return [s for s in out if abs(s[2] - ground) < 14]
def cut(g, box, near, sides):
    """Which sides of box (in pixels of the grey picture g) go through letters, or with less than near of a line's height between them"""
    H, W = g.shape; x0, y0, x1, y1 = (int(round(v)) for v in box); em = min(H, W) / 25; found = []
    for side, y in (("top", y0), ("bottom", y1)):
        if side in sides and 6 < y < H - 6:
            # Through letters: many thin pieces close together, just above it and just under it
            def text(r):
                s = strokes(g[r, max(0, x0):x1], em * .5); n = best = 1
                for a, b in zip(s, s[1:]):
                    n = n + 1 if b[0] - a[1] < 2.5 * em else 1; best = max(best, n)
                return best >= 4
            if all(text(r) for r in (y - 2, y - 1, y, y + 1)):
                found.append(side)
    for side, x in (("left", x0), ("right", x1)):
        if side not in sides or not 6 < x < W - 6:
            continue
        a, b = int(max(0, x - 2.2 * em)), int(min(W, x + 2.2 * em)); lines, now = [], []
        for r in list(range(max(0, y0), min(H, y1))) + [None]:
            s = strokes(g[r, a:b], em * .5) if r is not None else []
            if len(s) >= 2:
                now.append((r, s))
            elif now and (r is None or r - now[-1][0] > 3):
                lines.append(now); now = []
        for l in lines:
            h = l[-1][0] - l[0][0] + 1; ink = np.zeros(b - a, bool); every = [k for _, s in l for k in s]
            ground = np.median([k[2] for k in every]); same = [k for k in every if abs(k[2] - ground) < 14]
            for p, q, _g in same:
                ink[p:q + 1] = True
            # (letters stand on one ground; a photo doesn't)
            if not .12 * em < h < 2.5 * em or len(same) < .75 * len(every) or not .15 < ink.mean() < .97:
                continue
            before, after = np.flatnonzero(ink[:x - a]), np.flatnonzero(ink[x - a:])
            if len(before) and len(after) and after[0] + (x - a) - before[-1] - 1 < near * h:
                found.append(side); break
    return found
def grey(clip, t):
    s = M.picture(clip); w, h = int(s["width"]), int(s["height"]); r = M.run("ffmpeg", "-v", "error", "-ss", "%.3f" % t, "-i", os.path.abspath(clip), "-frames:v", "1", "-pix_fmt", "gray", "-f", "rawvideo", "-").stdout
    return np.frombuffer(r[:w * h], np.uint8).reshape(h, w).astype(int)
def leaks(P):
    """What hide covers has to stand still, in every frame, also just beside the box: privacy depends on it"""
    out = []
    for p in P["pics"]:
        clip = os.path.join(M.HERE, p["clip"]); s = M.picture(clip) if p["hide"] else None
        for r in p["hide"]:
            # The largest change of any block of 16 pixels: over the whole box a few small or pale letters would drown
            e = max(24, r[3] / 2); x, y = (int(max(0, v - e)) for v in r[:2]); w, h = (max(1, -(-int(min(int(s[k]), r[i] + r[i + 2] + e) - o) // 16)) * 16 for k, i, o in (("width", 0, x), ("height", 1, y)))
            f = np.frombuffer(M.run("ffmpeg", "-v", "error", "-ss", "%.3f" % p["a"], "-t", "%.3f" % (p["b"] - p["a"] + .05), "-i", os.path.abspath(clip), "-an", "-vf", "format=gray,pad=iw+16:ih+16,crop=%d:%d:%d:%d:exact=1" % (w, h, x, y), "-f", "rawvideo", "-").stdout, np.uint8); f = f[:len(f) // (w * h) * w * h].reshape(-1, h, w)
            t = next((i for i, v in enumerate(f) if np.abs(v.astype(int) - f[0]).reshape(h // 16, 16, w // 16, 16).mean((1, 3)).max() > 12), None)
            if t is not None or not len(f):
                out.append("beat at %.1f s: the picture moves under or just beside hide [%s], %.2f s into that piece: what it covers may show. Another moment, a shorter piece, or a crop without it" % (max(b["t"] for b in P["beats"] if b["t"] <= p["t"] + .001), ", ".join("%.3f" % (v / int(s[k])) for v, k in zip(r, ("width", "height") * 2)), (t or 0) / 30))
    return out
def cutsof(P):
    """Every cut as a frame, and whether the full colour lies over what is before and after it"""
    B, out = P["beats"], []
    for i, b in enumerate(B):
        full = "w" not in b
        out += [(round(b["t"] * P["fps"]), "w" not in B[i - 1], full)] if i else []
        out += [(round((b["t"] + c) * P["fps"]), False, False) for c in b.get("cuts", [])]
    return sorted(set(out))
def flashes(g, cuts, boxes):
    """Up to three frames at a cut that are wrong: nearly nothing in the whole picture, or a card that is black or empty and a moment further in its own piece isn't.
    (a card against itself: a dark site that slides in is as dark all the way)"""
    out = []; ink = lambda v: float((np.abs(v - np.median(v)) > 10).mean()) if v.size else 0; dark = lambda v: float((v < 9).mean()) if v.size else 0
    def card(i):
        if not boxes.get(i):
            return None
        x, y, X, Y = (int(round(v / 10)) for v in boxes[i]); v = g[i][max(0, y) + 1:max(0, Y) - 1, max(0, x) + 1:max(0, X) - 1].astype(int); return v if v.size > 200 else None
    for c, before, after in cuts:
        near = {i: g[i].astype(int) for i in range(max(0, c - 4), min(len(g), c + 6))}; got = None
        for a, b in ((a, a + k) for a in range(max(1, c - 3), c + 3) for k in (1, 2, 3) if a + k in near):
            was = near[a - 1]; was = np.abs(was - np.median(was)) > 40  # (its letters are still there: a card that fades out)
            if was.any() and min((np.abs(near[i] - np.median(near[i])) > 10)[was].mean() for i in range(a, b)) > .6:
                continue
            most = max(ink(near[i]) for i in range(a, b)); black = min(dark(near[i]) for i in range(a, b))
            if most < .05 and min(ink(near[a - 1]), ink(near[b])) > 2.5 * most + .02 or black > .9 and max(dark(near[a - 1]), dark(near[b])) < .5:
                got = (a, b, "nearly nothing is there"); break
        for first, ref, step, full, none in () if got else ((c, c + 3, 1, before, after), (c - 1, c - 4, -1, after, before)):
            if none:
                continue  # (the full colour has no card: what is left of one is being covered)
            good = [v for v in (card(ref + step * k) for k in range(4)) if v is not None]
            if len(good) < 2:
                continue
            bad = []
            for i in range(first, ref, step):
                v = card(i)
                if v is None:
                    continue
                if dark(v) > max(map(dark, good)) + .12:
                    bad.append((i, "a part of the card is black"))
                elif not full and min(map(ink, good)) > .04 and ink(v) < .25 * min(map(ink, good)):
                    bad.append((i, "the card is empty"))
            if bad:
                got = (min(bad)[0], max(bad)[0] + 1, bad[0][1]); break
        if got:
            out.append(got)
    return out
def edges(P):
    """Letters cut by the edge of a crop or a chat's box, before the film is made"""
    wrong, look = leaks(P), []
    for p in P["pics"]:
        b = next(b for b in reversed(P["beats"]) if b["t"] <= p["t"] + .001)
        if b.get("lines", 0) > 6:
            look.append("answer at %.1f s: %d lines are small and quickly gone: a lower answer box, around the lines that matter" % (b["t"], b["lines"]))
        clip = os.path.join(M.HERE, p["clip"])
        if b.get("calm") and not b.get("fill"):
            look.append("beat at %.1f s: is this a screen? Its letters go to the edge and the words lie over it: give crop, or fill true when that is meant" % b["t"])
        if not b.get("whole"):
            continue
        x, y, w, h = p["crop"]; box = (x, y, x + w, y + h); chat = b.get("ask") or b.get("grow")
        sides = ("top", "bottom", "left", "right"); g = M.covered(grey(clip, p["a"] + .03), p["hide"])
        if not chat:
            z = M.covered(grey(clip, max(p["a"] + .03, p["b"] - .1)), p["hide"]); part = np.s_[int(y):int(y + h), int(x):int(x + w)]
            if np.abs(g[part] - z[part]).mean() > 2:
                sides = sides[2:]  # (it scrolls: lines go through the edge anyway)
        for side in cut(g, box, .45 if chat else .16, sides):
            (wrong if chat else look).append("beat at %.1f s: the %s edge of %s goes through letters: %s" % (b["t"], side, "bubble or answer" if chat else "crop", "that box a little wider or higher there" if chat else "move it between words and lines"))
    return wrong, look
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
