# The template: picture, sound and colours (make.py, brand.py)

## film/make.py

```python
#!/usr/bin/env python3
# make.py: one film.json in, one video out.
#   take <raw> <in.mp4>       any phone video as a normal one (upright, 30 frames, normal colours)
#   plan                      the beats as the film has them, with their times
#   stills 1.2 5.6 ...        those moments at full size, without making the film
#   draft [out.mp4]           small and quick; final [out.mp4]: full size
# check.py looks at the result.
import base64, json, math, os, re, shutil, subprocess, sys
import numpy as np
from brand import fonts, theme
from plan import CLOCK, HERE, OUT, SR, around, has, pcm, picture, plan, probe, run

MARKS = {"de": "„“", "cs": "„“", "pl": "„”", "fr": ("« ", " »"), "es": "«»", "it": "«»", "pt": "“”", "ru": "«»", "sv": "””", "fi": "””", "da": "»«"}

def take(raw, to):
    v = picture(raw)
    hdr = "zscale=t=linear:npl=203,format=gbrpf32le,zscale=p=bt709,tonemap=mobius:desat=0,zscale=t=bt709:m=bt709:r=tv," if v.get("color_transfer") in ("arib-std-b67", "smpte2084") else ""
    # Picture and sound both from zero: what starts later is filled, not moved
    run("ffmpeg", "-y", "-v", "error", "-i", os.path.abspath(raw), "-map", "0:v:0", "-map", "0:a:0?", "-vf", "fps=30:start_time=0,scale='if(gt(iw,ih),-2,min(1440,iw))':'if(gt(iw,ih),min(1440,ih),-2)'," + hdr + "format=yuv420p", "-af", CLOCK % SR, "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-g", "30", "-c:a", "aac", "-b:a", "256k", "-movflags", "+faststart", os.path.abspath(to))
    v = picture(to)
    print("%s: %s x %s, %.1f s%s" % (to, v["width"], v["height"], float(probe(to)["format"]["duration"]), "" if has(to, "audio") else ", without sound"))

# ---- the picture: every piece of a clip in its place, private parts covered before anything else sees them
def shade(p):
    """The colour next to each box that hide covers, from the first frame of that piece: no bar is seen"""
    if not p["hide"]:
        return []
    path = os.path.join(HERE, p["clip"]); s = picture(path); w, h = int(s["width"]), int(s["height"])
    g = np.frombuffer(run("ffmpeg", "-v", "error", "-ss", "%.3f" % p["a"], "-i", path, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-").stdout, np.uint8)[:w * h * 3].reshape(h, w, 3)
    return [([math.floor(r[0]), math.floor(r[1]), math.ceil(r[2]) + 1, math.ceil(r[3]) + 1], "0x%02x%02x%02x" % tuple(int(v) for v in around(g, r))) for r in p["hide"]]
def film(P, k):
    (bw, bh), fps = P["base"], P["fps"]; bw, bh = int(bw * k) // 2 * 2, int(bh * k) // 2 * 2
    size, total, at = bw * bh * 3 // 2, round(P["dur"] * fps), 0
    empty = bytes([24]) * (bw * bh) + bytes([128]) * (bw * bh // 2)
    out = subprocess.Popen(["ffmpeg", "-nostdin", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", "%dx%d" % (bw, bh), "-r", str(fps), "-i", "-", "-vf", "setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709", "-c:v", "libx264", "-preset", "veryfast", "-crf", "14", "-g", str(fps), "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-movflags", "+faststart", os.path.join(OUT, "base.mp4")], stdin=subprocess.PIPE)
    for i, p in enumerate(P["pics"]):
        a, b = round(p["t"] * fps), round(min([P["dur"]] + [q["t"] for q in P["pics"][i + 1:i + 2]] + [b["t"] + b["d"] + .5 for b in P["beats"] if b["t"] <= p["t"] + .001 < b["t"] + b["d"]]) * fps)
        for _ in range(a - at):
            out.stdin.write(empty)
        x, y, w, h = p["crop"]; tw, th = (min(m, int(v * k) // 2 * 2 + 2) for v, m in zip(p["to"], (bw, bh)))
        vf = ("format=gbrp," if p["hide"] else "") + "".join("drawbox=%d:%d:%d:%d:color=%s:t=fill," % (*r, c) for r, c in shade(p)) + "crop=%d:%d:%d:%d,scale=%d:%d:out_color_matrix=bt709:out_range=tv,pad=%d:%d:0:0,setpts=(PTS-STARTPTS)/%s,fps=%d,format=yuv420p" % (w, h, x, y, tw, th, bw, bh, p["speed"], fps)
        src = subprocess.Popen(["ffmpeg", "-nostdin", "-v", "quiet", "-ss", "%.3f" % p["a"], "-t", "%.3f" % (p["b"] - p["a"] + .05), "-i", os.path.join(HERE, p["clip"]), "-an", "-vf", vf, "-f", "rawvideo", "-"], stdout=subprocess.PIPE)
        now = empty
        for _ in range(b - a):
            f = src.stdout.read(size)
            now = f if len(f) == size else now
            out.stdin.write(now)
        src.stdout.close(); src.wait(); at = b
    for _ in range(total - at):
        out.stdin.write(empty)
    out.stdin.close()
    if out.wait():
        sys.exit("The picture couldn't be made.")

# ---- the sound: a clean, even voice; under it, if wanted, a soft chord and a plucked note at each beat, made here
def sound(P, kind):
    N = int(P["dur"] * SR); v, raw = np.zeros(N + SR, np.float32), {}
    for c in P["voice"]:
        if c["clip"] not in raw:
            path = os.path.join(HERE, c["clip"])
            raw[c["clip"]] = pcm(path, ",highpass=f=80,afftdn=nr=10:nf=-42:tn=1") if has(path, "audio") else np.zeros(1, np.float32)
        x = raw[c["clip"]][int(c["a"] * SR):int(c["b"] * SR)].copy(); f = min(int(.015 * SR), len(x) // 2)
        if f < 2:
            continue
        r = np.sin(np.linspace(0, np.pi / 2, f)) ** 2; x[:f] *= r; x[-f:] *= r[::-1]
        loud = x[np.abs(x) > .01]
        if len(loud):
            x *= np.clip(.13 / np.sqrt(np.mean(loud ** 2)), .4, 5)
        i = int(c["t"] * SR); x = x[:len(v) - i]; v[i:i + len(x)] += x
    tmp = os.path.join(OUT, "voice.f32"); v[:N].tofile(tmp); f32 = ["-f", "f32le", "-ar", str(SR), "-ac", "1", "-i", tmp]
    v = np.frombuffer(run("ffmpeg", "-v", "error", *f32, "-af", "acompressor=threshold=-20dB:ratio=2.5:attack=8:release=120:makeup=1.5", "-f", "f32le", "-").stdout, np.float32)[:N]
    v = np.pad(v, (0, N - len(v))); s = np.zeros(N + 4 * SR)
    if kind != "none":
        hz = lambda m: 440 * 2 ** ((m - 69) / 12)
        def add(t, x, g):
            i = int(t * SR); x = x[:max(0, len(s) - i)]; s[i:i + len(x)] += x * g
        chords = [[50, 57, 62, 66], [47, 54, 59, 62], [43, 50, 55, 59], [45, 52, 57, 61]]; ts = [b["t"] for b in P["beats"]] + [P["dur"] + 1]
        for k in range(len(ts) - 1):
            L = ts[k + 1] - ts[k] + .5; t = np.arange(int(L * SR)) / SR; env = np.minimum(1, t / .35) * np.minimum(1, (L - t) / .5)
            for m in chords[k % 4]:
                add(ts[k], env * sum(np.sin(2 * np.pi * hz(m) * (1 + d) * t + d * 900) / 3 for d in (-.0015, 0, .0015)), .02)
            if k:
                t = np.arange(int(1.2 * SR)) / SR; f = hz(chords[k % 4][2] + 12)
                add(ts[k], np.sin(2 * np.pi * f * t + 1.2 * np.exp(-t * 22) * np.sin(4 * np.pi * f * t)) * np.exp(-t * 5.5) * np.minimum(1, t / .004), .08)
        w = np.ones(int(.12 * SR)) / int(.12 * SR); near = lambda x: np.convolve(x, w, "same")
        s = s[:N] * near(1 - .62 * np.clip(near(np.abs(v)) / .03, 0, 1)) * np.minimum(1, (P["dur"] - np.arange(N) / SR) / .6)
    # Two equal sides made here (what ffmpeg does with one side differs per version), then as loud as asked: a limiter takes some off, so measure and try again
    np.repeat((v + s[:N]).astype(np.float32), 2).tofile(tmp); f32[5] = "2"; want, gain = -13.8 if P["voice"] else -20, 0.0
    for _ in range(7):
        af = "volume=%.2fdB,alimiter=limit=0.79:attack=3:release=60:level=0" % gain
        now = re.findall(r"I:\s+(-?[\d.]+|-inf|nan) LUFS", run("ffmpeg", "-hide_banner", "-nostats", *f32, "-af", af + ",ebur128", "-f", "null", "-").stderr.decode())[-1]
        if now in ("-inf", "nan") or float(now) < -65 or abs(want - float(now)) < .25:
            break
        gain = min(40, gain + want - float(now))
    run("ffmpeg", "-v", "error", "-y", *f32, "-af", af, "-ar", SR, os.path.join(OUT, "mix.wav"))
    os.remove(tmp)

def make(E, to, small, stills=()):
    P = plan(E); k = .5 if small else 1; b = dict(E["brand"]); os.makedirs(OUT, exist_ok=True); T = theme(b); logo = None
    if b.get("logo"):
        path = os.path.join(HERE, b["logo"]); ext = path.rsplit(".", 1)[-1].lower()
        if os.path.isfile(path) and ext in ("svg", "png", "jpg", "jpeg", "webp"):
            logo = {"src": "data:image/%s;base64,%s" % ({"svg": "svg+xml", "jpg": "jpeg"}.get(ext, ext), base64.b64encode(open(path, "rb").read()).decode())}
        else:
            print("No logo at %s (svg, png, jpg or webp): the name instead." % b["logo"])
    lang = E.get("language", "en"); marks = MARKS.get(lang[:2], "“”")
    data = {"W": P["W"], "H": P["H"], "scale": k, "dur": P["dur"], "base": P["base"], "beats": P["beats"], "line": E.get("line", "wave"), "theme": T, "language": lang, "marks": list(marks), "logo": logo,
        "brand": {x: b.get(x, "") for x in ("name", "slogan", "address")}, "fonts": fonts(b, HERE)}
    with open(os.path.join(OUT, "data.js"), "w", encoding="utf-8") as f:
        f.write("window.FILM = " + json.dumps(data, ensure_ascii=False).replace("<", "\\u003c") + ";")
    page = open(os.path.join(HERE, "index.html"), encoding="utf-8").read()
    for key, x in (("w", round(P["W"] * k)), ("h", round(P["H"] * k)), ("d", P["dur"])):
        page = page.replace("@%s@" % key, str(x))
    with open(os.path.join(OUT, "index.html"), "w", encoding="utf-8") as f:
        f.write(page)
    for f in ("parts.js", "film.js", "draw.js"):
        shutil.copy(os.path.join(HERE, f), OUT)
    film(P, k); sound(P, E.get("sound", "soft"))
    env = dict(os.environ, DO_NOT_TRACK="1", HYPERFRAMES_NO_TELEMETRY="1", HYPERFRAMES_SKIP_SKILLS="1")
    if to:
        mute = os.path.join(OUT, "mute.mp4")
        run("hyperframes", "render", OUT, "-f", P["fps"], "-q", "draft" if small else "delivery", "--video-frame-format", "jpg" if small else "png", "-o", mute, env=env)
        run("ffmpeg", "-v", "error", "-y", "-i", mute, "-i", os.path.join(OUT, "mix.wav"), "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-t", P["dur"], "-movflags", "+faststart", os.path.abspath(to))
    elif stills:
        run("hyperframes", "snapshot", OUT, "--at", ",".join(stills), "--no-end", "-o", os.path.join(HERE, "stills"), env=env)
    return P, data

if __name__ == "__main__":
    what, more = (sys.argv[1:2] or [""])[0], sys.argv[2:]
    if what == "take" and len(more) == 2:
        take(*more)
    elif what in ("plan", "draft", "final", "stills"):
        E = json.load(open(os.path.join(HERE, "film.json"), encoding="utf-8"))
        P = plan(E)
        if what == "stills":
            from edges import leaks
            print("".join("WRONG %s\n" % x for x in leaks(P)), end=""); make(E, None, False, more); sys.exit("At full size, in stills/: " + ", ".join(sorted(f for f in os.listdir(os.path.join(HERE, "stills")) if f.endswith((".png", ".jpg")))))
        if what != "plan":
            from edges import leaks
            seen = leaks(P)
            if seen and what == "final":
                sys.exit("No film: what hide covers may show.\n" + "\n".join("WRONG " + x for x in seen))
            print("".join("WRONG %s\n" % x for x in seen), end=""); to = (more or [what + ".mp4"])[0]; make(E, to, what == "draft"); print(to)
        for b in P["beats"]:
            print("%6.2f %5.2f s  %-5s %s" % (b["t"], b["d"], b["type"], " ".join(w[0] for c in b.get("caps", []) for w in c["words"]) or " ".join(w[0] for w in b.get("words", [])) or b.get("title") or b.get("text", "")))
        print("%6.2f s in all" % P["dur"])
        if what == "plan":
            from edges import edges
            for kind, them in zip(("WRONG", "LOOK "), edges(P)):
                print("".join("%s %s\n" % (kind, x) for x in them), end="")
    else:
        sys.exit("make.py take <raw> <in.mp4> | plan | stills 1.2 5.6 ... | draft [out.mp4] | final [out.mp4]")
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
    # Over the footage: a veil in the brand's colour made dark (a light brand: the night's), so thick that light letters read on a white wall too
    pale = contrast("#ffffff", color) < 3; shade = blend("#14130f", color, .08) if pale else color; veil = .5
    while contrast("#ffffff", shade) < 11:
        shade = blend(shade, "#000000", .1)
    while contrast("#ffffff", blend("#ffffff", shade, veil)) < 4.8:
        veil += .02
    worst = blend("#ffffff", shade, veil); own = contrast(color, blend("#ffffff", "#14130f", .56)) >= 1.5 and contrast(color, "#14130f") >= 4.5  # (its own colour behind a word there, or white)
    return {"pill": color if own else "#ffffff", "onPill": on if own else color if contrast(color, "#ffffff") >= 4.5 else "#14130f", "night": "#14130f", "dim": .56, "capSoft": blend("#14130f", "#ffffff", .78), "shade": shade, "veil": round(veil, 2), "lit": "#ffffff", "litSoft": blend(shade, "#ffffff", .6), "pick": color if pale and contrast(color, worst) >= 3 else "#ffffff", "paper": paper, "ink": ink, "color": color, "on": on, "accent": accent, "line": color if contrast(color, paper) >= 2 else accent,
        "soft": blend(paper, ink, .32), "onSoft": blend(color, on, .46), "card": card,
        "edge": "rgba(255,255,255,.10)" if dark else "rgba(20,19,15,.05)", "shadow": "rgba(0,0,0,.55)" if dark else "rgba(20,19,15,.16)"}

# ---- fonts: open ones only, from Fontsource (npm), with every script they have
AS_OF = "2026-12-20"  # the packages as they were on this day: the same film next year
def fonts(b, home):
    """The brand's font and the one for italics, in out/fonts. No other font instead: the brand would not see it"""
    own, to = os.path.join(home, "fonts"), os.path.join(home, "out", "fonts"); os.makedirs(to, exist_ok=True); css, got = "", {}; main = b.get("font") or "Gelasio"
    for name in dict.fromkeys([main, "Gelasio"]):
        slug = re.sub("[^a-z0-9]+", "-", name.lower()).strip("-"); why = ""
        for scope in ("@fontsource-variable", "@fontsource"):
            pack = os.path.join(own, "node_modules", scope, slug)
            if not os.path.isdir(pack):
                # (a folder of its own: without --prefix npm goes to whatever project is above this one)
                r = subprocess.run(["npm", "i", "--prefix", own, "--before", AS_OF, "--no-audit", "--no-fund", "--ignore-scripts", scope + "/" + slug], cwd=home, stdin=subprocess.DEVNULL, capture_output=True); why = r.stderr.decode("utf-8", "replace")[-400:]
            files = [f for f in (("index.css", "wght-italic.css") if "variable" in scope else ("400.css", "700.css", "400-italic.css")) if os.path.isfile(os.path.join(pack, f))]
            if files:
                break
        else:
            sys.exit('The font "%s" didn\'t come. The name is right (fontsource.org)? Then once more; else the nearest open font in brand.font.\n%s' % (name, why))
        text = "".join(open(os.path.join(pack, f), encoding="utf-8").read() for f in files)
        shutil.copytree(os.path.join(pack, "files"), os.path.join(to, slug), dirs_exist_ok=True)
        css += text.replace("./files/", "./" + slug + "/")
        got[name] = ("'%s'" % re.search(r"font-family: '([^']+)'", text).group(1), any("italic" in f for f in files))
    with open(os.path.join(to, "fonts.css"), "w", encoding="utf-8") as f:
        f.write(css)
    rest = "'Noto Serif','Noto Sans','Noto Color Emoji',serif"; (face, slanted), base = got[main], got["Gelasio"][0]
    return {"main": ",".join(dict.fromkeys([face, base])) + "," + rest, "slant": ",".join(dict.fromkeys([face if slanted else base, base])) + "," + rest}
```
