# The template: measuring and contact sheets (check.py)

## film/check.py

```python
#!/usr/bin/env python3
# check.py <video>                      measures it and the layout of every beat: what is wrong is listed
# check.py <video> sheet <out.jpg> [cuts | start | beats | 1.5 2 ...]   one picture with those moments
import io, json, os, re, shutil, subprocess, sys, urllib.parse, glob
from concurrent.futures import ThreadPoolExecutor
import numpy as np
import make as M

def chrome():
    for c in [os.environ.get("HYPERFRAMES_BROWSER_PATH"), "/opt/computer/animate/chrome-headless-shell-linux64/chrome-headless-shell"] + sorted(glob.glob(os.path.expanduser("~/.cache/hyperframes/**/chrome-headless-shell"), recursive=True)) + [shutil.which(x) for x in ("chromium", "chromium-browser", "google-chrome")] + ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]:
        if c and os.path.isfile(c):
            return c
    sys.exit("There is no Chrome: run setup.sh.")
def layout(times):
    """Where every text is at these moments, asked of the page itself"""
    url = "file://" + os.path.join(M.OUT, "index.html") + "#probe=" + urllib.parse.quote(json.dumps(times))
    r = subprocess.run([chrome(), "--headless", "--no-sandbox", "--disable-gpu", "--allow-file-access-from-files", "--window-size=1920,1920", "--virtual-time-budget=20000", "--dump-dom", url], stdin=subprocess.DEVNULL, capture_output=True, timeout=180)
    m = re.search(r"PROBE(\{.*\})EBORP", r.stdout.decode("utf-8", "replace"), re.S)
    if not m:
        sys.exit("The page gave no layout:\n" + r.stderr.decode("utf-8", "replace")[-800:])
    import html
    return json.loads(html.unescape(m.group(1)))
def moments(P, what):
    ts, end = [], P["dur"] - .04
    if what == "start":
        ts = [0, .2, .5, .8, 1.1, 1.5, 2, 2.5, 3]
    for b in P["beats"]:
        if what == "cuts":
            ts += [x + d for x in [b["t"]] * (b["t"] > 0) + [b["t"] + c for c in b.get("cuts", [])] for d in (-.07, .07)]
        if what == "beats":
            ts += [b["t"] + min(.3, b["d"] / 4), b["t"] + b["d"] / 2, b["t"] + b["d"] - .35]
    return sorted({round(min(max(t, 0), end), 2) for t in ts})
def frame(video, t, vf):
    return subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-ss", "%.3f" % t, "-i", video, "-frames:v", "1", "-vf", vf, "-f", "image2pipe", "-c:v", "ppm", "-"], capture_output=True).stdout
def sheet(video, to, ts):
    from PIL import Image, ImageDraw, ImageFont
    ts = ts[:40]; v = M.picture(video); ratio = v["width"] / v["height"]; n = len(ts)
    cols = min(n, 8 if ratio < .8 else 5 if ratio < 1.3 else 4); rows = -(-n // cols)
    w = int(min(1880 / cols - 6, (1880 / rows - 6) * ratio, 460)) // 2 * 2; h = round(w / ratio)
    with ThreadPoolExecutor(4) as p:
        got = list(p.map(lambda t: frame(video, t, "scale=%d:%d" % (w, h)), ts))
    S = Image.new("RGB", (cols * (w + 6), rows * (h + 6)), "#777"); d = ImageDraw.Draw(S)
    try:
        f = ImageFont.truetype("DejaVuSans.ttf", 17)
    except OSError:
        f = ImageFont.load_default(17)
    for i, (t, b) in enumerate(zip(ts, got)):
        x, y = i % cols * (w + 6), i // cols * (h + 6)
        if b:
            S.paste(Image.open(io.BytesIO(b)).convert("RGB"), (x, y))
        s = "%d:%05.2f" % (t // 60, t % 60); q = d.textbbox((x + 4, y + 3), s, font=f); d.rectangle((q[0] - 3, q[1] - 2, q[2] + 3, q[3] + 2), fill="#000"); d.text((x + 4, y + 3), s, font=f, fill="#ffe34d")
    S.save(to, quality=82); print("%s: %d moments" % (to, n))

def check(video, E):
    P, T, wrong = M.plan(E), M.theme(E["brand"]), []
    v = M.picture(video); size, dur = (int(v["width"]), int(v["height"])), float(M.probe(video)["format"]["duration"])
    if size not in ((P["W"], P["H"]), (P["W"] // 2, P["H"] // 2)):
        wrong.append("size %d x %d" % size)
    if abs(dur - P["dur"]) > .1:
        wrong.append("%.2f s long, planned %.2f" % (dur, P["dur"]))
    if P["beats"][0]["type"] == "clip" and not P["beats"][0].get("caps") or P["beats"][0]["d"] > 4.5:
        wrong.append("the start: nothing to read, or over 4.5 s before something changes")
    for name, a, b, least in (("text", "ink", "paper", 7), ("text on the card", "ink", "card", 7), ("quotes", "accent", "paper", 4.5), ("quotes on the card", "accent", "card", 4.5), ("on the colour", "on", "color", 4.5)):
        c = M.contrast(T[a], T[b])
        if c < least:
            wrong.append("contrast of %s %.1f (at least %s)" % (name, c, least))
    r = subprocess.run(["ffmpeg", "-nostdin", "-hide_banner", "-nostats", "-i", video, "-af", "ebur128=peak=true", "-f", "null", "-"], capture_output=True).stderr.decode("utf-8", "replace")
    loud, peak = (float(re.findall(p, r)[-1].replace("nan", "-inf")) for p in (r"I:\s+(-?[\d.]+|-inf|nan) LUFS", r"Peak:\s+(-?[\d.]+|-inf|nan) dBFS"))
    if P["voice"] and not -15 <= loud <= -13:
        wrong.append("loudness %.1f LUFS (about -14)" % loud)
    if peak > -.9:
        wrong.append("peak %.1f dB (under -1)" % peak)
    # Blank: a frame of nearly one colour. (While a colour opens or closes there is one for a moment, so two in a row count)
    n = 48; raw = subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-i", video, "-vf", "fps=10,scale=%d:%d,format=gray" % (n, n), "-f", "rawvideo", "-"], capture_output=True).stdout
    g = np.frombuffer(raw, np.uint8); g = g[:len(g) // (n * n) * n * n].reshape(-1, n * n).astype(float); flat = g.std(1) < 2.2
    for i in range(1, len(flat)):
        if flat[i] and flat[i - 1]:
            wrong.append("a blank picture at %.1f s" % (i / 10))
    # Text: inside the safe area, not over another text or over the card, not too small, long enough to read
    ts = sorted({round(x, 2) for b in P["beats"] for x in [b["t"] + b["d"] * k for k in (.35, .6, .85)] + [(c["a"] + c["b"]) / 2 for c in b.get("caps", [])] if x < P["dur"]}); L = layout(ts); x0, y0, x1, y1 = L["safe"]; seen = set()
    small = 30 if P["H"] > P["W"] else 24
    for m in L["at"]:
        for i, f in enumerate(m["found"]):
            a, b, c, d = f["box"]; what = '"%s" at %.1f s' % (f["text"][:40], m["t"])
            says = (["outside the safe area"] if a < x0 - 1 or b < y0 - 1 or c > x1 + 1 or d > y1 + 1 else []) + (["cut off"] if f["over"] else []) + (["too small"] if f["px"] < small else [])
            others = [g["box"] for g in m["found"][i + 1:]] + ([[m["card"][0], m["card"][1], m["card"][0] + m["card"][2], m["card"][1] + m["card"][3]]] if m["card"] else [])
            says += ["over something else"] if any(min(c, o[2]) - max(a, o[0]) > 4 and min(d, o[3]) - max(b, o[1]) > 4 for o in others) else []
            for s in says:
                if (f["text"], s) not in seen:
                    seen.add((f["text"], s)); wrong.append("%s: %s" % (what, s))
    for b in P["beats"]:
        n = len(" ".join(str(b.get(k, "")) for k in ("quote", "label", "kicker", "title", "text", "accent", "number")).split())
        if n and b["d"] < .5 + .22 * n:
            wrong.append("beat at %.1f s: %d words in %.1f s is too quick to read" % (b["t"], n, b["d"]))
    print("%d x %d, %.2f s, %.1f LUFS, peak %.1f dB, %d moments looked at" % (size + (dur, loud, peak, len(ts))))
    print("\n".join("WRONG " + x for x in wrong) or "All good. Now look at it yourself.")
    return wrong

if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit("check.py <video> [sheet <out.jpg> cuts | start | beats | 1.5 2 ...]")
    film = lambda: json.load(open(os.path.join(M.HERE, "film.json"), encoding="utf-8"))
    if len(sys.argv) > 3 and sys.argv[2] == "sheet":
        a = sys.argv[4:] or ["beats"]
        sheet(sys.argv[1], sys.argv[3], moments(M.plan(film()), a[0]) if a[0] in ("cuts", "start", "beats") else [float(x) for x in a])
    else:
        sys.exit(1 if check(sys.argv[1], film()) else 0)
```
