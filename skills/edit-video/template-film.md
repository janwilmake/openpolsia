# The template: the parts of the film and their places (film.js)

## film/film.js

```js
// film.js: draws the film at any moment t, from data.js (make.py writes it).
// Everything is a function of t: no clock and no library, so each frame is
// the same in every render. HyperFrames asks for a moment with "hf-seek".
const F = window.FILM, { W, H } = F, T = F.theme, $ = (s) => document.querySelector(s);
const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const out3 = (u) => 1 - Math.pow(1 - u, 3), io3 = (u) => (u < 0.5 ? 4 * u * u * u : 1 - Math.pow(2 - 2 * u, 3) / 2);
const sine = (u) => 0.5 - Math.cos(Math.PI * u) / 2, back = (u, s = 1.4) => 1 + (s + 1) * Math.pow(u - 1, 3) + s * Math.pow(u - 1, 2);
/** How far something that starts at a and takes d is, eased */
const p = (t, a, d, ease = out3) => ease(clamp((t - a) / d));
const mix = (a, b, u) => a + (b - a) * u;
const tall = H > W * 1.2, wide = W > H * 1.2;
// Where things go, per shape. safe: no text outside it (the apps' own buttons and names are there)
const S = tall
  ? { line: [40, 1040, 225, 58], top: 335, bottom: 1580, x: 40, w: 1000, cap: 108, say: 100, hook: 184, title: 172, big: 0.7, safe: [50, 100, 1030, 1610] }
  : wide
    ? { line: [70, 1850, 130, 40], top: 220, bottom: 1010, x: 80, w: 1000, cap: 92, say: 84, hook: 210, title: 178, big: 0.8, safe: [60, 24, 1860, 1040] }
    : { line: [50, 1030, 118, 30], top: 178, bottom: 1030, x: 90, w: 900, cap: 74, say: 66, hook: 150, title: 132, big: 0.82, safe: [40, 24, 1040, 1050] };
const el = (cls, parent, tag = "div") => { const e = document.createElement(tag); if (cls) e.className = cls; parent.append(e); return e; };
const css = (e, o) => { for (const k in o) e.style[k] = typeof o[k] === "number" && k !== "opacity" && k !== "zIndex" ? o[k] + "px" : o[k]; };
/** The largest letters, at most max, with which it fits in w by h: no word is ever cut or broken */
function fit(e, w, h, max, min = 26) {
  let a = min, b = max;
  const ok = (s) => { e.style.fontSize = s + "px"; return e.scrollWidth <= w + 1 && e.offsetHeight <= h + 1; };
  if (ok(max)) return max;
  while (b - a > 1) { const m = (a + b) / 2; if (ok(m)) a = m; else b = m; }
  ok(Math.floor(a)); return Math.floor(a);
}
/** The same for a title: a little smaller when that saves a line (no single word left on the last one) */
function fitTitle(e, w, h, max) {
  const s = fit(e, w, h, max), rows = () => Math.round(e.offsetHeight / parseFloat(e.style.fontSize) / 1.05), n = rows();
  for (const k of [0.93, 0.86, 0.79]) { e.style.fontSize = s * k + "px"; if (rows() < n) return s * k; }
  e.style.fontSize = s + "px"; return s;
}
// ---- the line: one motif, small as progress, large on the full-colour screens
const MOTIF = {
  wave: (u, n) => Math.sin(u * Math.PI * 2 * n) * (0.75 + 0.25 * Math.sin(u * 9 + 1)),
  steps: (u, n) => { const k = u * n * 2, f = Math.floor(k), r = k - f; return 0.9 - 1.8 * ((f + io3(clamp((r - 0.35) / 0.3))) / (n * 2)); },
  peaks: (u, n) => { const k = (u * n) % 1; return (Math.abs(k - 0.5) * 4 - 1) * (0.5 + 0.5 * ((Math.floor(u * n) * 7) % 3) / 2); },
  pulse: (u, n) => { const k = (u * n) % 1; return k < 0.55 ? 0 : k < 0.65 ? -(k - 0.55) * 10 : k < 0.8 ? -1 + (k - 0.65) * 13 : k < 0.9 ? 0.95 - (k - 0.8) * 9.5 : 0; },
  straight: () => 0,
};
const motif = MOTIF[F.line] || MOTIF.wave;
const trace = (x0, x1, y, amp, n) => { let d = ""; for (let i = 0; i <= 240; i++) { const u = i / 240; d += `${i ? "L" : "M"}${mix(x0, x1, u).toFixed(1)} ${(y + amp * motif(u, n)).toFixed(1)}`; } return d; };

const B = F.beats, items = [], isFull = (b) => b.type === "hook" || b.type === "title" || b.type === "end";
let len, bigLen, runs = [];
/** Shows an item from a to b: it comes up, stays still, leaves quickly */
const item = (e, a, b, o = {}) => items.push({ e, a, b, up: 40, d: 0.34, ease: out3, leave: 0.13, ...o });

function captions(b, box, parent, size, colours) {
  const inner = box.w * 0.95; // (the colour behind a word is a little wider than the word)
  const all = (b.caps || []).map((c) => {
    const e = el("cap", parent); css(e, { width: inner });
    const ws = c.words.map(([w, a, z]) => { const s = el("w", e, "span"); el("", s, "i").style.background = colours.pill; el("", s, "b").textContent = w; return { s, i: s.firstChild, a, z }; });
    return { e, ws, c };
  });
  // About one size for the beat, so the words don't jump; a very long word makes only its own caption small
  const px = all.map((x) => fit(x.e, inner, box.h, size)), least = Math.min(...px);
  let h = 0;
  for (const [i, x] of all.entries()) { x.e.style.fontSize = Math.min(px[i], least * 1.4) + "px"; h = Math.max(h, x.e.offsetHeight); }
  for (const x of all) item(x.e, x.c.a, x.c.b, { up: 28, d: 0.18, words: x.ws, colours });
  return { h, place: (x, y, low) => all.forEach((c) => css(c.e, { left: x + (box.w - inner) / 2, top: low ? y + h - c.e.offsetHeight : y })) };
}
function logo(parent, h, max) {
  const L = F.logo;
  if (!L) return null;
  const w = Math.min(max, h * L.ratio), tall = w / L.ratio, e = el("logo", parent);
  css(e, { width: w, height: tall, flex: "none" });
  if (L.how === "mask") css(e, { background: "currentColor", webkitMask: `url(${L.src}) center/contain no-repeat`, mask: `url(${L.src}) center/contain no-repeat` });
  else {
    css(e, { background: `url(${L.src}) center/contain no-repeat` });
    if (L.how === "tile") css(e, { backgroundColor: L.tile, backgroundSize: "auto 100%", boxSizing: "content-box", backgroundOrigin: "content-box", padding: tall * 0.18, borderRadius: tall * 0.3 });
    if (L.how === "own") css(e, { borderRadius: tall * 0.2 });
  }
  return e;
}
/** What the logo needs on the full colour: one colour is redrawn in the text's; one that would drown gets a tile */
async function readLogo() {
  if (!F.logo) return;
  const img = new Image(); img.src = F.logo.src;
  try { await img.decode(); } catch { F.logo = null; return; }
  const w = img.naturalWidth || 300, h = img.naturalHeight || 300, c = document.createElement("canvas"); c.width = 96; c.height = 96;
  F.logo.ratio = w / h;
  const g = c.getContext("2d", { willReadFrequently: true }); g.drawImage(img, 0, 0, 96, 96);
  const d = g.getImageData(0, 0, 96, 96).data, lum = (r, gg, b) => [r, gg, b].map((v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
  const con = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05), hex = (s) => lum(...[1, 3, 5].map((i) => parseInt(s.slice(i, i + 2), 16)));
  const px = [];
  for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 200) px.push([d[i], d[i + 1], d[i + 2]]);
  if (!px.length) { F.logo = null; return; }
  const corner = [0, 95, 96 * 95, 96 * 96 - 1].every((i) => d[i * 4 + 3] > 200), mean = [0, 1, 2].map((k) => px.reduce((s, x) => s + x[k], 0) / px.length);
  const spread = px.reduce((s, x) => s + Math.hypot(x[0] - mean[0], x[1] - mean[1], x[2] - mean[2]), 0) / px.length;
  const seen = (bg) => px.filter((x) => con(lum(...x), hex(bg)) >= 2).length / px.length;
  F.logo.how = corner && px.length > 96 * 96 * 0.8 ? "own" : spread < 14 ? "mask" : seen(T.color) > 0.9 ? "plain" : "tile";
  F.logo.tile = seen("#ffffff") >= seen("#14130f") ? "#ffffff" : "#14130f";
}

function build() {
  css($("#stage"), { width: W, height: H, transform: `scale(${F.scale})` });
  for (const s of ["#run", "#bigs"]) { $(s).setAttribute("width", W); $(s).setAttribute("height", H); }
  css($("#full"), { width: W, height: H });
  const [x0, x1, ly, amp] = S.line, d = trace(x0, x1, ly, amp, 3);
  for (const s of ["#line", "#ghost"]) $(s).setAttribute("d", d);
  $("#ghost").setAttribute("stroke", T.ink); $("#ghost").setAttribute("stroke-opacity", 0.16); $("#line").setAttribute("stroke", T.line);
  $("#big").setAttribute("d", trace(-40, W + 40, H * S.big, H * (tall ? 0.055 : 0.08), 2)); $("#big").setAttribute("stroke", T.on);
  len = $("#line").getTotalLength(); bigLen = $("#big").getTotalLength();
  $("#line").style.strokeDasharray = len; $("#big").style.strokeDasharray = bigLen;
  const paper = { pill: T.color, on: T.on, soft: T.soft, after: T.ink }, full = { pill: T.on, on: T.color, soft: T.onSoft, after: T.on };
  const gap = tall ? 64 : 40, textX = tall ? 50 : wide ? 1140 : 60, textW = wide ? 700 : W - 2 * textX;
  B.forEach((b, i) => {
    const end = b.t + b.d, fresh = i && isFull(B[i - 1]) ? -0.4 : 0; // (it is there already when the colour closes)
    if (b.type === "hook") {
      const e = el("hook", $("#fulls")), lines = b.lines.map((l) => { const x = el("l", e, "span"); return { x, ws: l.map(([w, a]) => { const s = el("w", x, "span"); s.textContent = w; return { s, a }; }) }; });
      const w = W - 2 * (tall ? 70 : wide ? 130 : 64), top = S.hook;
      css(e, { left: (W - w) / 2, width: w });
      // Each line as large as it fits, but the lines stay family
      for (const l of lines) { l.x.style.display = "inline-block"; l.px = fit(l.x, w, 9999, top, 40); }
      const least = Math.min(...lines.map((l) => l.px));
      for (const l of lines) { l.px = Math.min(l.px, least * 1.5); l.x.style.fontSize = l.px + "px"; l.x.style.display = "block"; }
      const room = H * (S.big - (tall ? 0.16 : 0.13)) - S.safe[1] - 60, k = Math.min(1, room / e.offsetHeight);
      for (const l of lines) l.x.style.fontSize = l.px * k + "px";
      css(e, { top: Math.max(S.safe[1] + 40, H * (tall ? 0.43 : 0.4) - e.offsetHeight / 2) });
      item(e, b.t - 1, end + (isFull(B[i + 1] || {}) ? 0.03 : 0.3), { up: 0, d: 0.01, leave: 0.15, hook: lines.flatMap((l) => l.ws) });
    }
    if (b.type === "title") {
      const e = el("title", $("#fulls")), w = W - 2 * (tall ? 70 : wide ? 130 : 64), x = (W - w) / 2, both = b.caps?.length;
      css(e, { left: x, width: w });
      const ts = [[b.text, "span"], [b.accent, "em"]].filter(([s]) => s).map(([s, tag]) => { const y = el("t", e, tag); y.textContent = s; return y; });
      const topH = tall ? 150 : 110;
      fitTitle(e, w, H * (S.big - (tall ? 0.17 : 0.13)) - S.safe[1] - topH - (both ? 40 : 0), S.title);
      const y = Math.max(S.safe[1] + topH + 20, H * (tall ? 0.42 : 0.44) - e.offsetHeight / 2);
      css(e, { top: y });
      item(e, b.t + 0.04, end + (isFull(B[i + 1] || {}) ? 0 : 0.3), { up: 0, d: 0.01, parts: ts });
      const top = el("", $("#top")); css(top, { display: "flex", alignItems: "center", gap: 22, fontSize: tall ? 58 : 46 });
      const l = logo(top, tall ? 76 : 60, w * 0.6);
      if (!l || F.logo.ratio < 2) { const n = el("", top, "span"); n.textContent = F.brand.name; fit(top, w, 999, tall ? 58 : 46); }
      css($("#top"), { left: x, top: y - topH }); item($("#top"), b.t + 0.14, end + 0.3, { up: 0, side: -30 });
      if (both) captions(b, { w, h: tall ? 140 : 100 }, $("#fulls"), S.cap * 0.57, full).place(x, tall ? 1468 : H - 140, false);
    }
    if (b.type === "end") {
      const e = $("#end"), w = W - 2 * (tall ? 80 : 120), l = logo(e, tall ? 220 : 170, w * 0.66), parts = l ? [l] : [];
      css(e, { width: w, left: (W - w) / 2, gap: tall ? 44 : 28 });
      const say = (cls, text, size) => { if (!text) return; const x = el(cls, e); x.textContent = text; x.style.maxWidth = w + "px"; fit(x, w, H * 0.26, size); parts.push(x); };
      if (!l || F.logo.ratio < 2) say("n", F.brand.name, l ? (tall ? 62 : 50) : S.title * 0.9);
      say("s", F.brand.slogan, l ? S.cap : S.cap * 0.86); say("a", F.brand.address, S.cap * 0.62);
      css(e, { top: Math.max(S.safe[1], H * (tall ? 0.41 : 0.42) - e.offsetHeight / 2) });
      item(e, b.t + 0.05, 1e9, { up: 0, d: 0.01, parts, step: 0.13, first: 0.12 });
    }
    if (b.type === "clip" || b.type === "card") {
      const say = b.quote || b.label, room = S.bottom - S.top;
      const c = captions(b, { w: textW, h: wide ? room * 0.7 : tall ? 420 : 210 }, $("#texts"), S.cap, paper);
      let sayE = null, sayH = 0;
      if (say) { sayE = el("say", $("#texts")); css(sayE, { width: textW }); sayE.textContent = b.quote ? F.marks[0] + b.quote + F.marks[1] : b.label; fit(sayE, textW, wide ? room * 0.6 : tall ? 360 : 180, S.say); sayH = sayE.offsetHeight; }
      const texts = (c.h ? c.h + gap : 0) + (sayH ? sayH + gap : 0);
      let box = { x: S.x, w: S.w, h: 0 };
      if (wide && !texts) { box.w = 1400; box.x = (W - box.w) / 2; }
      const most = wide ? room : room - texts;
      if (b.type === "clip") box.h = clamp((box.w * b.h) / b.w, 260, most);
      if (b.type === "clip" && !tall && (box.w * b.h) / b.w > most * 1.35 && b.h > b.w) { const w = Math.max(most * 0.8, (most * b.w) / b.h); box.x += (box.w - w) / 2; box.w = w; }
      let pe = null;
      if (b.type === "card") {
        pe = el("paper", $("#texts")); css(pe, { left: box.x, width: box.w }); const k = tall ? 1 : 0.78;
        if (!tall) pe.style.padding = "48px 56px";
        const add = (cls, text, size) => { if (!text) return null; const x = el(cls, pe, "span"); x.textContent = text; x.style.fontSize = size * k + "px"; return x; };
        const parts = [add("k", b.kicker, 54), add("n", b.number, 230), add("h", b.title, 104), add("p", b.text, 54)].filter(Boolean), inner = pe.clientWidth - parseFloat(getComputedStyle(pe).paddingLeft) * 2;
        for (const x of parts) (x.className === "h" ? fitTitle : fit)(x, inner, 9999, parseFloat(x.style.fontSize));
        for (let n = 0; n < 14 && pe.offsetHeight > most; n++) for (const x of parts) x.style.fontSize = parseFloat(x.style.fontSize) * 0.94 + "px";
        box.h = pe.offsetHeight; pe.lines = parts;
      }
      // Short card: the words above it; tall card: under it. What is shown belongs under it
      const above = !wide && c.h && (sayH || box.h < (tall ? 760 : 420)), sum = wide ? box.h : box.h + texts;
      let y = S.top + (room - sum) * (tall ? 0.42 : 0.5);
      if (wide) {
        const th = c.h + sayH + (c.h && sayH ? gap : 0), ty = S.top + (room - th) / 2;
        c.place(textX, ty, false); if (sayE) css(sayE, { left: textX, top: ty + (c.h ? c.h + gap : 0) });
      } else {
        if (above) { c.place(textX, y, true); y += c.h + gap; }
        box.y = y; y += box.h + gap;
        if (c.h && !above) { c.place(textX, y, false); y += c.h + gap; }
        if (sayE) css(sayE, { left: textX, top: y });
      }
      box.y ??= y;
      if (sayE) item(sayE, b.t + (b.sayAt ?? 0.45), end, { up: 56, d: 0.42, ease: back });
      if (pe) { css(pe, { top: box.y }); item(pe, b.t + fresh, end, { up: 90, d: 0.46, ease: (u) => back(u, 1.1), parts: pe.lines, first: 0.14, step: 0.1 }); }
      b.box = box; b.fresh = fresh;
      if (b.type === "clip") {
        const q = B[i - 1]; b.same = q?.box && q.type === "clip" && Math.abs(q.box.h - box.h) < 8 && Math.abs(q.box.y - box.y) < 8;
        b.k = Math.max(box.w / b.w, box.h / b.h);
        b.marks = (b.mark || []).map((m) => { const e = el("mark", $("#cam")); css(e, { left: m[0] * b.w - 8, top: m[1] * b.h - 4, width: m[2] * b.w + 16, height: m[3] * b.h + 8 }); return e; });
      }
    }
    if (b.tag) { b.tagE = el("tag", $("#stage")); b.tagE.textContent = b.tag; $("#stage").insertBefore(b.tagE, $("#full")); }
  });
  css($("#cam"), { width: F.base[0], height: F.base[1] });
  // Runs of full-colour screens: each opens from the line's dot and falls back into it
  for (const b of B) { const r = runs.at(-1); if (!isFull(b)) continue; if (r && Math.abs(r.b - b.t) < 0.01) r.b = b.t + b.d; else runs.push({ a: b.t, b: b.t + b.d }); }
  let last = -1e9;
  for (const b of B) if (b.tagE) { const w = b.tagE.offsetWidth, q = pointAt(b.t + b.d); const x = clamp(Math.max(q.x - w / 2, last + 14), S.safe[0], S.safe[2] - w); css(b.tagE, { left: x, top: tall ? 104 : 26 }); last = x + w; }
}
```
