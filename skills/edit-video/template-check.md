# The template: measuring and contact sheets (check.py)

## film/check.py

```python
#!/usr/bin/env python3
# check.py <video>                      measures it and the layout of every beat: what is wrong is listed
# check.py <video> sheet <out.jpg> [cuts | start | beats | 1.5 2 0:10-0:14 ...]   one picture with those moments
import io, json, os, re, subprocess, sys, threading, time
from concurrent.futures import ThreadPoolExecutor
import numpy as np
import plan as M
from brand import contrast, theme
from edges import cut, edges, grey
STILL = .15  # mean change of a small grey picture in 0.1 s

def chrome():
    """The Chrome HyperFrames renders with: it knows where"""
    said = M.run("hyperframes", "browser", "path", env=dict(os.environ, DO_NOT_TRACK="1", HYPERFRAMES_NO_TELEMETRY="1")).stdout.decode()
    return next((x.strip() for x in reversed(said.splitlines()) if os.path.isfile(x.strip())), None) or sys.exit("hyperframes names no Chrome: " + said[-300:])
def layout(times):
    """Where every text is at these moments, asked of the page itself once it says it is ready"""
    p = subprocess.Popen(["sh", "-c", 'exec "$@" 3<&0 4>&1 >/dev/null </dev/null', "sh", chrome(), "--headless", "--no-sandbox", "--disable-gpu", "--allow-file-access-from-files", "--window-size=1920,1920", "--remote-debugging-pipe"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    late, n, why = threading.Timer(150, p.kill), 0, "no answer in 150 s, or its Chrome stopped"; late.start()
    def ask(method, session=None, **params):
        nonlocal n
        n += 1; p.stdin.write(json.dumps({"id": n, "method": method, "params": params, **({"sessionId": session} if session else {})}).encode() + b"\0"); p.stdin.flush(); got = b""
        while True:
            c = p.stdout.read(1)
            if not c:
                raise OSError
            if c != b"\0":
                got += c; continue
            m = json.loads(got); got = b""
            if m.get("id") == n:
                return m.get("result") or {}
    try:
        page = ask("Target.createTarget", url="file://" + os.path.join(M.OUT, "index.html"))["targetId"]; me = ask("Target.attachToTarget", targetId=page, flatten=True)["sessionId"]
        while True:
            r = ask("Runtime.evaluate", me, expression="location.protocol != 'file:' || document.readyState != 'complete' ? null : window.probe ? probe(%s) : Promise.reject('it has no film: its scripts did not run')" % json.dumps(times), awaitPromise=True, returnByValue=True)
            if "exceptionDetails" in r:
                e = r["exceptionDetails"]["exception"]; why = str(e.get("description") or e.get("value")); break
            if r.get("result", {}).get("value"):
                return r["result"]["value"]
            time.sleep(.1)
    except (OSError, KeyError):
        pass
    finally:
        late.cancel(); p.kill(); p.communicate()
    sys.exit("The page of the film can't be measured: %s.\nThe film itself is made. Run check.py once more; the same again: make.py draft or final again (it writes the page in out/ anew), then check.py." % why)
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
def times(xs):
    """1.5, 0:12.4 or a piece (0:10-0:14, in 12 moments)"""
    out, sec = [], lambda s: sum(float(v) * 60 ** i for i, v in enumerate(reversed(s.split(":"))))
    for x in xs:
        try:
            a, *z = [sec(s) for s in x.split("-")]
        except ValueError:
            sys.exit("%s isn't a moment: 1.5, 0:12.4, 0:10-0:14, cuts, start or beats" % x)
        out += [a + (z[0] - a) * i / 11 for i in range(12)] if z else [a]
    return out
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

def loudness(path, *part):
    """How loud a file is, 100 times a second, from where its picture starts"""
    x = np.frombuffer(M.run("ffmpeg", "-v", "error", *part, "-i", os.path.abspath(path), "-vn", "-af", M.CLOCK % 16000 + ",highpass=f=200,lowpass=f=3500", "-f", "f32le", "-ac", "1", "-").stdout, np.float32)
    return np.sqrt((x[:len(x) // 160 * 160].reshape(-1, 160) ** 2).mean(1))
def sync(video, P):
    """Is each piece of voice heard when its picture says it? Raw clip against film, and the words against the clip"""
    film, wrong, known = loudness(video), [], {}
    alike = lambda x, y: float(np.corrcoef(x, y)[0, 1]) if len(x) == len(y) and x.std() > 0 and y.std() > 0 else -1
    for v in P["voice"]:
        clip = os.path.join(M.HERE, v["clip"])
        if clip not in known:
            known[clip] = loudness(clip) if M.has(clip, "audio") else np.zeros(1); all_ = known[clip]; ws = M.heard.get(v["clip"], [])
            silent = sum(all_[int(w["start"] * 100):int(w["end"] * 100) + 1].max(initial=0) < .05 * np.quantile(all_, .95) for w in ws)
            if silent > .2 * len(ws):
                wrong.append("%s: %d of its %d words are where it is silent: make its words again" % (v["clip"], silent, len(ws)))
        raw = loudness(clip, "-ss", "%.3f" % v["a"], "-t", "%.3f" % (v["b"] - v["a"])) if M.has(clip, "audio") else np.zeros(1); at, n = round(v["t"] * 100), len(raw)
        if n < 70 or raw.max() < .003:
            continue
        got = {lag: alike(raw, film[at + lag:at + lag + n]) for lag in range(-150, 151) if at + lag >= 0}; best = max(got, key=got.get)
        if abs(best) > 6 and got[best] > got.get(0, -1) + .12:
            wrong.append("the voice at %.1f s is %.2f s too %s: it isn't with its picture" % (v["t"], abs(best) / 100, "late" if best > 0 else "early"))
    return wrong

def flashes(g, cuts):
    """Up to three frames within two of a cut with a black part, or with nearly nothing in the picture, and not so just before and after"""
    out = []; full = (np.abs(g - np.median(g, 1)[:, None]) > 10).mean(1)
    for c in sorted(set(cuts)):
        for a, b in ((a, a + k) for a in range(max(1, c - 2), c + 3) for k in (1, 2, 3) if a + k < len(g)):
            now, most = g[a:b].max(0), full[a:b].max(); black = ((now < 14) & (np.minimum(g[a - 1], g[b]) - now > 60)).sum() > 36
            if black or most < .05 and min(full[a - 1], full[b]) > 2.5 * most + .02:
                out.append((a, b, "black" if black else "empty")); break
    return out
def check(video, E):
    P, T = M.plan(E), theme(E["brand"]); wrong, look = edges(P)
    v = M.picture(video); size, dur = (int(v["width"]), int(v["height"])), float(M.probe(video)["format"]["duration"])
    if size not in ((P["W"], P["H"]), (P["W"] // 2, P["H"] // 2)):
        wrong.append("size %d x %d" % size)
    if abs(dur - P["dur"]) > .1:
        wrong.append("%.2f s long, planned %.2f" % (dur, P["dur"]))
    B = P["beats"]; first = B[0]; colour = [b for b in B if b["type"] == "title" and "w" not in b]
    if first["type"] == "clip" and not first.get("caps") and not first.get("words") or first["d"] > 4.5:
        wrong.append("the start: nothing to read, or over 4.5 s before something changes")
    # Video, not slides: the picture from the start, or back within three seconds
    for b in B:
        if "w" not in b and b["type"] != "end":
            if b["t"] <= 3 and b["t"] + b["d"] > 3.2 and P["pics"]:
                wrong.append("no picture until %.1f s (at most 3): a shorter hook or title, or the title over a clip" % (b["t"] + b["d"]))
        if b["type"] == "card" and b["d"] > 3.2 and not any(v["t"] < b["t"] + b["d"] - .3 and v["t"] + v["b"] - v["a"] > b["t"] + .3 for v in P["voice"]):
            wrong.append("card at %.1f s: %.1f s without a voice (at most 3)" % (b["t"], b["d"]))
        if "w" in b and b["shown"] < b["d"] - .54:
            wrong.append("beat at %.1f s: the picture stands still for %.1f s: give it more" % (b["t"], b["d"] - b["shown"]))
    # Not over three seconds in a row without a picture (the end counts for itself)
    since = 0.0
    for b in B:
        if "w" in b or b["type"] == "end":
            if b["t"] - since > 3.3 and P["pics"] and since > 0:
                wrong.append("no picture from %.1f to %.1f s (at most 3 s in a row): give a card or title there a clip" % (since, b["t"]))
            since = b["t"] + b["d"]
        if b.get("twice"):
            (wrong if b["type"] == "title" else look).append("%s at %.1f s: %s stand there twice, in it and in the captions: the voice's own words, or all others" % (b["type"], b["t"], ", ".join(b["twice"])))
    if len(colour) > 1 or any(b["d"] > 2.4 for b in colour):
        wrong.append("full-colour titles: at most one, of about 1.5 s; put the others over a clip")
    for name, a, b, least in (("text", "ink", "paper", 7), ("text on the card", "ink", "card", 7), ("quotes", "accent", "paper", 4.5), ("quotes on the card", "accent", "card", 4.5), ("on the colour", "on", "color", 4.5), ("over the footage", "lit", "shade", 9)):
        c = contrast(T[a], T[b])
        if c < least:
            wrong.append("contrast of %s %.1f (at least %s)" % (name, c, least))
    r = subprocess.run(["ffmpeg", "-nostdin", "-hide_banner", "-nostats", "-i", video, "-af", "ebur128=peak=true", "-f", "null", "-"], capture_output=True).stderr.decode("utf-8", "replace")
    loud, peak = (float(re.findall(p, r)[-1].replace("nan", "-inf")) for p in (r"I:\s+(-?[\d.]+|-inf|nan) LUFS", r"Peak:\s+(-?[\d.]+|-inf|nan) dBFS"))
    if P["voice"] and not -15 <= loud <= -13:
        wrong.append("loudness %.1f LUFS (about -14)" % loud)
    if peak > -.9:
        wrong.append("peak %.1f dB (under -1)" % peak)
    # Blank: a frame of nearly one colour. (While a colour opens or closes there is one for a moment, so two in a row count)
    n = 48; raw = subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-i", video, "-vf", "scale=%d:%d,format=gray" % (n, n), "-f", "rawvideo", "-"], capture_output=True).stdout
    g = np.frombuffer(raw, np.uint8); g = g[:len(g) // (n * n) * n * n].reshape(-1, n * n).astype(float); every, fps = g, P["fps"]; g = g[fps // 20::fps // 10]; flat = g.std(1) < 2.2
    for i in range(1, len(flat)):
        if flat[i] and flat[i - 1]:
            wrong.append("a blank picture at %.1f s" % (i / 10))
    dark = min(sum(int(T[k][i:i + 2], 16) * w for i, w in ((1, .3), (3, .59), (5, .11))) for k in ("paper", "color")) < 24  # (there it may be the ground)
    for a, b, what in flashes(every, [round((b["t"] + x) * fps) for b in B for x in [0] + b.get("cuts", [])]):
        (look if dark and what == "black" else wrong).append("a flash at %.2f s: for %d frame%s %s: sheet x.jpg %.3f %.3f %.3f" % (a / fps, b - a, "s" * (b - a > 1), "a part of the picture is black" if what == "black" else "nearly nothing is there", (a - 1) / fps, a / fps, b / fps))
    # Nothing moves, or nobody speaks, for long (the end counts for itself)
    end = B[-1]["t"] if B[-1]["type"] == "end" else P["dur"]; since = 0
    for i in range(1, len(g)):
        if np.abs(g[i] - g[i - 1]).mean() > STILL or i / 10 >= end:
            if min(i / 10, end) - since > 2.6:
                look.append("hardly anything moves from %.1f to %.1f s (at most 2.5): shorter, a mark, zoom or quote that comes later, or a cut" % (since, min(i / 10, end)))
            since = i / 10
            if since >= end:
                break
    if P["voice"]:
        vs = sorted((v["t"], v["t"] + v["b"] - v["a"]) for v in P["voice"]); since, quiet = 0.0, 0.0
        for a, z in vs + [(end, end)]:
            if a - since > max(2.8, .8 + sum(b["read"] for b in B if b.get("grow") and since < b["t"] + .5 < a)):  # (an answer takes its time to read)
                look.append("no voice from %.1f to %.1f s, only the chord: shorter, a voice under it, or the next sentence sooner" % (since, a))
            quiet += max(0, a - since); since = max(since, z)
        quiet -= sum(b["d"] for b in B if b.get("grow"))  # (an answer in text is what they came for)
        if end > 15 and quiet > end / 2:
            look.append("no voice (nor a chat's answer) in %.0f of the %.0f s before the end: more of what is said, less to read" % (quiet, end))
    wrong += sync(video, P)
    # Text: inside the safe area, not over another text or a picture that isn't dark there, not too small, no word alone; heads whole
    ts = sorted({round(x, 2) for b in B for x in [b["t"] + b["d"] * k for k in (.35, .6, .85)] + [(c["a"] + c["b"]) / 2 for c in b.get("caps", [])] if x < P["dur"]}); L = layout(ts); x0, y0, x1, y1 = L["safe"]; seen = set()
    if not L["font"]:
        wrong.append("the brand's font isn't the one that is drawn: make it again")
    small = 30 if P["H"] > P["W"] else 24; meet = lambda p, q: min(p[2], q[2]) - max(p[0], q[0]) > 4 and min(p[3], q[3]) - max(p[1], q[1]) > 4
    def once(key, where, text):
        if key not in seen:
            seen.add(key); where.append(text)
    for m in L["at"]:
        V = m["view"]
        for i, f in enumerate(m["found"]):
            a, b, c, d = f["box"]
            says = (["outside the safe area"] if a < x0 - 1 or b < y0 - 1 or c > x1 + 1 or d > y1 + 1 else []) + (["cut off"] if f["over"] else []) + (["too small"] if f["px"] < small else []) + (["one word alone on a line: other words"] if f["alone"] else [])
            others = [g["box"] for g in m["found"][i + 1:] if "tag" not in (f["name"], g["name"])] + ([V["box"]] if V and not V["over"] and not V["whole"] and f["name"] != "tag" else [])
            says += ["on the screen's own letters"] if V and V["whole"] and meet(f["box"], V["box"]) else []
            says += ["over something else"] if any(meet(f["box"], o) for o in others) else []
            says += ["over what focus keeps free"] if V and V["keep"] and meet(f["box"], V["keep"]) else []
            for s in says:
                once((f["text"], s), wrong, '"%s" at %.1f s: %s' % (f["text"][:40], m["t"], s))
        if V and V["keep"] and any(k * s < v * s - 6 for k, v, s in zip(V["keep"], V["box"], (1, 1, -1, -1))):
            once(("keep", V["beat"]), wrong, "beat at %.1f s: what focus keeps is cut off" % B[V["beat"]]["t"])
        if V and V["whole"] and not V["grows"] and any(k * s < v * s - 8 for k, v, s in zip(V["all"], V["box"], (1, 1, -1, -1))):
            once(("crop", V["beat"]), wrong, "beat at %.1f s: a part of the crop falls off" % B[V["beat"]]["t"])
        if V and V["whole"] and not V["grows"] and P["H"] > P["W"] and V["box"][2] - V["box"][0] < .7 * P["W"]:
            once(("small", V["beat"]), look, "beat at %.1f s: the screen is small: a crop about as wide as high" % B[V["beat"]]["t"])
        if V and V["whole"] and not V["grows"] and P["H"] > P["W"] and m["t"] > B[V["beat"]]["t"] + .8 * B[V["beat"]]["d"]:
            ys = [V["box"]] + [f["box"] for f in m["found"]]; used = max(y[3] for y in ys) - min(y[1] for y in ys)
            if used < .42 * P["H"] and not B[V["beat"]].get("ask"):
                once(("empty", V["beat"]), look, "beat at %.1f s: half of the picture is empty: a higher crop, or a quote or label under it" % B[V["beat"]]["t"])
        if V and not V["whole"] and not V["keep"] and not B[V["beat"]].get("fill") and V["box"][1] - V["all"][1] > .06 * (V["all"][3] - V["all"][1]):
            once(("top", V["beat"]), look, "beat at %.1f s: the top of the picture falls off. A screen: give crop, then that piece is whole. A person: focus, a box around the head" % B[V["beat"]]["t"])
    # A move that ends in the middle of a word
    zooms = [b for b in B if b.get("zoom")]
    for b, m in zip(zooms, layout([round(b["t"] + b["d"] - .15, 2) for b in zooms])["at"] if zooms else []):
        p, V = next(p for p in P["pics"] if abs(p["t"] - b["t"]) < .01), m["view"]
        if V:
            (X, Y, X1, Y1), (x, y, w, h) = V["all"], p["crop"]; v = V["box"]; at = lambda i, o, n, l, s: l + (v[i] - o) / (n - o) * s
            seen = (at(0, X, X1, x, w), at(1, Y, Y1, y, h), at(2, X, X1, x, w), at(3, Y, Y1, y, h)); last = [q for q in P["pics"] if b["t"] - .01 < q["t"] < b["t"] + b["d"] - .01][-1]
            for side in cut(grey(os.path.join(M.HERE, last["clip"]), max(last["a"], last["b"] - .15)), seen, .16, ("left", "right")):
                look.append("beat at %.1f s: the zoom ends with the %s edge through a word: a wider box, or one that stops between words" % (b["t"], side))
    for b in P["beats"]:
        n = len(" ".join(str(b.get(k, "")) for k in ("quote", "label", "kicker", "title", "text", "accent", "number")).split())
        if n and b["d"] < .5 + .22 * n:
            wrong.append("beat at %.1f s: %d words in %.1f s is too quick to read" % (b["t"], n, b["d"]))
    print("%d x %d, %.2f s, %.1f LUFS, peak %.1f dB, %d moments looked at" % (size + (dur, loud, peak, len(ts))))
    print("".join("LOOK  %s\n" % x for x in look) + "\n".join("WRONG " + x for x in wrong) or "All good. Now look at it yourself.")
    return wrong

if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit("check.py <video> [sheet <out.jpg> cuts | start | beats | 1.5 2 0:10-0:14 ...]")
    film = lambda: json.load(open(os.path.join(M.HERE, "film.json"), encoding="utf-8"))
    if len(sys.argv) > 3 and sys.argv[2] == "sheet":
        a = sys.argv[4:] or ["beats"]
        sheet(sys.argv[1], sys.argv[3], moments(M.plan(film()), a[0]) if a[0] in ("cuts", "start", "beats") else times(a))
    else:
        sys.exit(1 if check(sys.argv[1], film()) else 0)
```
