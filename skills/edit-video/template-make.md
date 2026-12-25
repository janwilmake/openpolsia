# The template: times, picture and sound (make.py)

## film/make.py

```python
#!/usr/bin/env python3
# make.py: one film.json in, one video out.
#   take <raw> <in.mp4>       any phone video as a normal one (upright, 30 frames, normal colours)
#   words <in.mp4> [lang]     each spoken word with its time: in.mp4.json
#   plan                      the beats as the film has them, with their times
#   draft [out.mp4]           small and quick; final [out.mp4]: full size
# check.py looks at the result.
import json, os, re, shutil, subprocess, sys
import numpy as np
from brand import contrast, fonts, theme

HERE = os.path.dirname(os.path.abspath(__file__))
OUT, SR = os.path.join(HERE, "out"), 48000
SIZES = {"vertical": (1080, 1920), "square": (1080, 1080), "wide": (1920, 1080)}
MARKS = {"de": "„“", "cs": "„“", "pl": "„”", "fr": ("« ", " »"), "es": "«»", "it": "«»", "pt": "“”", "ru": "«»", "sv": "””", "fi": "””", "da": "»«"}

def run(*c, **k):
    r = subprocess.run([str(x) for x in c], stdin=subprocess.DEVNULL, capture_output=True, **k)
    if r.returncode:
        sys.exit("%s failed:\n%s" % (c[0], (r.stderr or r.stdout).decode("utf-8", "replace")[-1500:]))
    return r
def probe(path):
    if not os.path.isfile(path):
        sys.exit("There is no file " + path)
    return json.loads(run("ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", path).stdout)
def picture(path):
    s = [x for x in probe(path)["streams"] if x["codec_type"] == "video"]
    if not s:
        sys.exit("There is no picture in " + path)
    return s[0]
def pcm(path, *more, rate=SR):
    return np.frombuffer(run("ffmpeg", "-v", "error", "-i", path, *more, "-vn", "-f", "f32le", "-ac", "1", "-ar", rate, "-").stdout, np.float32)

# ---- getting ready
def take(raw, to):
    v, sound = picture(raw), any(s["codec_type"] == "audio" for s in probe(raw)["streams"])
    hdr = "zscale=t=linear:npl=203,format=gbrpf32le,zscale=p=bt709,tonemap=mobius:desat=0,zscale=t=bt709:m=bt709:r=tv," if v.get("color_transfer") in ("arib-std-b67", "smpte2084") else ""
    run("ffmpeg", "-y", "-v", "error", "-i", raw, "-map", "0:v:0", "-map", "0:a:0?", "-vf", "fps=30,scale='if(gt(iw,ih),-2,min(1440,iw))':'if(gt(iw,ih),min(1440,ih),-2)'," + hdr + "format=yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-g", "30", "-c:a", "aac", "-b:a", "256k", "-ar", SR, "-movflags", "+faststart", to)
    v = picture(to)
    print("%s: %s x %s, %.1f s%s" % (to, v["width"], v["height"], float(probe(to)["format"]["duration"]), "" if sound else ", without sound"))

def words(path, language=None):
    if shutil.which("words"):  # the computer's own command, when it has it: the same file
        r = subprocess.run(["words", path] + (["--language", language] if language else []))
        sys.exit(r.returncode)
    from faster_whisper import WhisperModel
    parts, info = WhisperModel(os.environ.get("WORDS_MODEL", "large-v3-turbo"), device="cpu", compute_type="int8").transcribe(pcm(path, rate=16000), language=language, word_timestamps=True, vad_filter=True)
    got = [{"word": w.word.strip(), "start": round(float(w.start), 3), "end": round(float(w.end), 3)} for p in parts for w in p.words or []]
    with open(path + ".json", "w", encoding="utf-8") as f:
        json.dump({"language": info.language, "words": got}, f, ensure_ascii=False)
    print(info.language, " ".join("%s@%.2f" % (w["word"], w["start"]) for w in got))

# ---- the plan: from times in the clips to times in the film
heard = {}
def awake(clip, ws):
    """A speech model puts a word after a pause up to 0.3 s early: it starts where the sound does"""
    path = os.path.join(HERE, clip)
    if not os.path.isfile(path) or not any(s["codec_type"] == "audio" for s in probe(path)["streams"]):
        return ws
    x = pcm(path, rate=16000); n = 160; x = x[:len(x) // n * n].reshape(-1, n); x = np.sqrt((x ** 2).mean(1)); end = -1
    for w in ws:
        a, b = int(w["start"] * 100), int(w["end"] * 100); part = x[a:b]
        if w["start"] - end > .2 and len(part) and part.max() > 0:
            w["start"] = round(min(w["start"] + int(np.argmax(part > part.max() * .06)) / 100, max(w["start"], w["end"] - .08)), 3)
        end = w["end"]
    return ws
def said(clip, a, b, fix):
    """The words of clip between a and b"""
    if clip not in heard:
        p = os.path.join(HERE, clip + ".json")
        heard[clip] = awake(clip, json.load(open(p, encoding="utf-8"))["words"]) if os.path.isfile(p) else []
    return [(fix.get(w["word"].strip(), w["word"].strip()), w["start"], w["end"]) for w in heard[clip] if a - .02 <= (w["start"] + w["end"]) / 2 <= b + .02 and fix.get(w["word"].strip(), w["word"].strip())]
def snap(clip, a, b, fix):
    """a to b on whole words, with a little air and never a piece of a neighbour"""
    ws = said(clip, a, b, fix)
    if not ws:
        return a, b, ws
    every = heard[clip]
    before = max([w["end"] for w in every if w["end"] <= ws[0][1] + .01 and w["start"] < ws[0][1]] or [0])
    after = min([w["start"] for w in every if w["start"] >= ws[-1][2] - .01] or [1e9])
    return max(0, ws[0][1] - .12, min(before + .02, ws[0][1])), min(ws[-1][2] + .15, max(after - .02, ws[-1][2])), ws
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
def lines(ws, most):
    n = max(1, round(sum(len(w[0]) + 1 for w in ws) / most)); best = None
    def split(rest, k):
        if k == 1:
            yield [rest]; return
        for i in range(1, len(rest) - k + 2):
            for more in split(rest[i:], k - 1):
                yield [rest[:i]] + more
    for s in split(ws, min(n, len(ws))):
        long = max(sum(len(w[0]) + 1 for w in l) for l in s)
        if best is None or long < best[0]:
            best = (long, s)
    return best[1]

def plan(E):
    W, H = SIZES.get(E.get("size", "vertical")) or sys.exit("size is vertical, square or wide")
    fix, t, beats, voice, pics = E.get("spelling") or {}, 0.0, [], [], []
    for n, b in enumerate(E["beats"], 1):
        kind = b.get("type", "clip")
        def bad(why):
            sys.exit("Beat %d (%s): %s" % (n, kind, why))
        if kind not in ("hook", "title", "clip", "card", "end"):
            bad("type is hook, title, clip, card or end")
        def parts(x):
            ps = x.get("parts") or ([[x["from"], x["to"]]] if "from" in x and "to" in x else [])
            for a, z in ps:
                if not 0 <= a < z:
                    bad("from %s to %s isn't a piece of a clip" % (a, z))
            return ps
        o = {k: b[k] for k in ("text", "accent", "kicker", "title", "number", "quote", "label", "tag", "sayAt", "zoomAt", "markAt") if k in b}
        clip, speed = b.get("clip"), float(b.get("speed", 1))
        own = [snap(clip, a, z, fix) if speed == 1 and not b.get("mute") else (a, z, []) for a, z in parts(b)] if clip else []
        # Speech: the clip's own (the picture and the voice stay together), or another piece under it ("voice")
        v = b.get("voice")
        spoken = [(v.get("clip", clip),) + snap(v.get("clip", clip), a, z, fix) for a, z in parts(v)] if v else [(clip,) + x for x in own if speed == 1 and not b.get("mute")]
        at, ws = b.get("voiceAt", 0), []
        for c, a, z, w in spoken:
            voice.append({"clip": c, "t": t + at, "a": a, "b": z})
            ws += [(x, t + at + s - a, t + at + e - a) for x, s, e in w]
            at += z - a
        shown = sum(z - a for a, z, _ in own) / speed if kind == "clip" else 0
        text = " ".join(str(b.get(k, "")) for k in ("quote", "label", "kicker", "title", "number", "text", "accent"))
        read = .9 + .27 * len(text.split()) + (b.get("sayAt", .45) if b.get("quote") or b.get("label") else 0) if text.strip() else 0
        d = float(b.get("seconds") or max(at if spoken else 0, shown, read, 2.2 if kind == "end" else 1.0))
        if kind == "clip":
            if not own:
                bad("needs clip, from and to (or parts)")
            s = picture(os.path.join(HERE, clip)); sw, sh = int(s["width"]), int(s["height"])
            box = lambda r: r if len(r) == 4 and all(0 <= x <= 1 for x in r) and r[2] > 0 and r[3] > 0 and r[0] + r[2] <= 1.001 and r[1] + r[3] <= 1.001 else bad("a box is [x, y, width, height] in parts of the picture (0 to 1), not %s" % (r,))
            x, y, w, h = box(b.get("crop") or [0, 0, 1, 1])
            inside = lambda r: [(r[0] - x) / w, (r[1] - y) / h, r[2] / w, r[3] / h]
            k = min(1440 / (w * sw), 1800 / (h * sh), 1.5)
            o.update(w=round(w * sw * k), h=round(h * sh * k), focus=b.get("focus") or [.5, .4], cuts=[], mark=[inside(box(m)) for m in b.get("mark") or []])
            if b.get("zoom"):
                o["zoom"] = inside(box(b["zoom"]))
            i = 0
            for a, z, _ in own:
                if i:
                    o["cuts"].append(round(i, 3))
                pics.append({"clip": clip, "t": t + i, "a": a, "b": z, "speed": speed, "crop": [x * sw, y * sh, w * sw, h * sh], "to": [o["w"], o["h"]], "hide": [[r[0] * sw, r[1] * sh, r[2] * sw, r[3] * sh] for r in (box(m) for m in b.get("hide") or [])]})
                i += (z - a) / speed
        if kind == "hook":
            if not ws:
                w = (b.get("text") or bad("needs clip, from and to, or text")).split(); d = float(b.get("seconds") or .6 + .24 * len(w)); ws = [(x, t + .05 + i * .16, t + .2 + i * .16) for i, x in enumerate(w)]
            o["lines"] = [[[x, round(a, 3)] for x, a, _ in l] for l in lines(ws, 12 if H > W else 17)]
        elif ws:
            ps = phrases(ws, 31 if H > W else 36)
            o["caps"] = [{"a": max(t, p[0][1] - .06), "b": min(t + d, ps[i + 1][0][1] - .06 if i + 1 < len(ps) else 1e9, p[-1][2] + .9), "words": [[x, round(a, 3), round(z, 3)] for x, a, z in p]} for i, p in enumerate(ps)]
        o.update(type=kind, t=round(t, 3), d=round(d, 3)); beats.append(o); t += d
    fps = int(E.get("fps", 30)); dur = round(round(t * fps) / fps, 3)
    if beats[-1]["type"] == "end":
        beats[-1]["d"] = round(dur - beats[-1]["t"], 3)
    return {"W": W, "H": H, "fps": fps, "dur": dur, "beats": beats, "voice": voice, "pics": pics, "base": [max([p["to"][0] for p in pics] + [320]) // 2 * 2 + 2, max([p["to"][1] for p in pics] + [320]) // 2 * 2 + 2]}

# ---- the picture: every piece of a clip in its place, private parts covered before anything else sees them
def film(P, k, cover):
    (bw, bh), fps = P["base"], P["fps"]; bw, bh = int(bw * k) // 2 * 2, int(bh * k) // 2 * 2
    size, total, at = bw * bh * 3 // 2, round(P["dur"] * fps), 0
    empty = bytes([24]) * (bw * bh) + bytes([128]) * (bw * bh // 2)
    out = subprocess.Popen(["ffmpeg", "-nostdin", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", "%dx%d" % (bw, bh), "-r", str(fps), "-i", "-", "-vf", "setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709", "-c:v", "libx264", "-preset", "veryfast", "-crf", "14", "-g", str(fps), "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-movflags", "+faststart", os.path.join(OUT, "base.mp4")], stdin=subprocess.PIPE)
    for i, p in enumerate(P["pics"]):
        a, b = round(p["t"] * fps), round(min([q["t"] for q in P["pics"][i + 1:i + 2]] + [b["t"] + b["d"] for b in P["beats"] if b["t"] <= p["t"] + .001 < b["t"] + b["d"]]) * fps)
        for _ in range(a - at):
            out.stdin.write(empty)
        x, y, w, h = p["crop"]; tw, th = (max(2, int(v * k) // 2 * 2) for v in p["to"])
        vf = "".join("drawbox=%d:%d:%d:%d:color=%s:t=fill," % (*r, cover.replace("#", "0x")) for r in p["hide"]) + "crop=%d:%d:%d:%d,scale=%d:%d:out_color_matrix=bt709:out_range=tv,pad=%d:%d:0:0,setpts=(PTS-STARTPTS)/%s,fps=%d,format=yuv420p" % (w, h, x, y, tw, th, bw, bh, p["speed"], fps)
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
            raw[c["clip"]] = pcm(path, "-af", "highpass=f=80,afftdn=nr=10:nf=-42:tn=1") if any(s["codec_type"] == "audio" for s in probe(path)["streams"]) else np.zeros(1, np.float32)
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
    (v + s[:N]).astype(np.float32).tofile(tmp)
    r = run("ffmpeg", "-hide_banner", "-nostats", *f32, "-af", "ebur128", "-f", "null", "-").stderr.decode()
    now = float(re.findall(r"I:\s+(-?[\d.]+|-inf|nan) LUFS", r)[-1].replace("nan", "-inf"))
    gain = -13.6 - now if now > -60 and P["voice"] else (-20 - now if now > -60 else 0)  # (without a voice: softer)
    run("ffmpeg", "-v", "error", "-y", *f32, "-af", "volume=%.2fdB,alimiter=limit=0.79:attack=3:release=60:level=0" % gain, "-ar", SR, "-ac", "2", os.path.join(OUT, "mix.wav"))
    os.remove(tmp)

def make(E, to, small):
    P = plan(E); k = .5 if small else 1; b = dict(E["brand"]); os.makedirs(OUT, exist_ok=True); T = theme(b); logo = None
    if b.get("logo"):
        path = os.path.join(HERE, b["logo"]); ext = path.rsplit(".", 1)[-1].lower()
        if os.path.isfile(path) and ext in ("svg", "png", "jpg", "jpeg", "webp"):
            import base64
            logo = {"src": "data:image/%s;base64,%s" % ({"svg": "svg+xml", "jpg": "jpeg"}.get(ext, ext), base64.b64encode(open(path, "rb").read()).decode())}
        else:
            print("No logo at %s (svg, png, jpg or webp): the name instead." % b["logo"])
    lang = E.get("language", "en"); marks = MARKS.get(lang[:2], "“”")
    data = {"W": P["W"], "H": P["H"], "scale": k, "dur": P["dur"], "base": P["base"], "beats": P["beats"], "line": E.get("line", "wave"), "theme": T, "language": lang, "marks": list(marks), "logo": logo,
        "brand": {x: b.get(x, "") for x in ("name", "slogan", "address")}, "fonts": fonts(b, HERE)}
    with open(os.path.join(OUT, "data.js"), "w", encoding="utf-8") as f:
        f.write("window.FILM = " + json.dumps(data, ensure_ascii=False).replace("</", "<\\/") + ";")
    page = open(os.path.join(HERE, "index.html"), encoding="utf-8").read()
    for key, x in (("w", round(P["W"] * k)), ("h", round(P["H"] * k)), ("d", P["dur"])):
        page = page.replace("@%s@" % key, str(x))
    with open(os.path.join(OUT, "index.html"), "w", encoding="utf-8") as f:
        f.write(page)
    for f in ("film.js", "draw.js"):
        shutil.copy(os.path.join(HERE, f), OUT)
    film(P, k, T["cover"]); sound(P, E.get("sound", "soft"))
    if to:
        tool = shutil.which("hyperframes") or os.path.join(HERE, "node_modules", ".bin", "hyperframes")
        env = dict(os.environ, DO_NOT_TRACK="1", HYPERFRAMES_NO_TELEMETRY="1", HYPERFRAMES_SKIP_SKILLS="1")
        run(tool, "render", OUT, "-f", P["fps"], "-q", "draft" if small else "delivery", "--video-frame-format", "jpg" if small else "png", "-o", os.path.abspath(to), env=env)
    return P, data

if __name__ == "__main__":
    what, more = (sys.argv[1:2] or [""])[0], sys.argv[2:]
    if what == "take" and len(more) == 2:
        take(*more)
    elif what == "words" and more:
        words(*more[:2])
    elif what in ("plan", "draft", "final"):
        E = json.load(open(os.path.join(HERE, "film.json"), encoding="utf-8"))
        P = plan(E)
        if what != "plan":
            to = (more or [what + ".mp4"])[0]; make(E, to, what == "draft"); print(to)
        for b in P["beats"]:
            print("%6.2f %5.2f s  %-5s %s" % (b["t"], b["d"], b["type"], " ".join(w[0] for c in b.get("caps", []) for w in c["words"]) or " ".join(w[0] for l in b.get("lines", []) for w in l) or b.get("title") or b.get("text", "")))
        print("%6.2f s in all" % P["dur"])
    else:
        sys.exit("make.py take <raw> <in.mp4> | words <in.mp4> [language] | plan | draft [out.mp4] | final [out.mp4]")
```
