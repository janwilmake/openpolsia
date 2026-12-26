# The template: what the film is built from (parts.js) and each moment of it (draw.js)

## film/parts.js

```js
// parts.js: what film.js builds the film from: sizes and places per shape, big words in lines, the line, the logo.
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
// Where things go, per shape. box: the picture or card, always the same place; foot: no text under it, and none
// outside safe (the apps' own buttons and names are there); under foot is only picture, card and line
const S = tall
  ? { line: [40, 1040, 150, 32], box: { x: 40, y: 236, w: 1000, h: 1636 }, foot: 1590, talk: 900, cap: 100, say: 92, hook: 196, title: 164, end: 118, big: 0.72, safe: [50, 100, 1030, 1610] }
  : wide
    ? { line: [80, 1840, 64, 20], box: { x: 80, y: 130, w: 1760, h: 910 }, foot: 990, talk: 780, cap: 104, say: 84, hook: 190, title: 150, end: 104, big: 0.84, safe: [60, 24, 1860, 1040] }
    : { line: [30, 1050, 62, 18], box: { x: 30, y: 116, w: 1020, h: 934 }, foot: 1010, talk: 900, cap: 78, say: 66, hook: 150, title: 124, end: 84, big: 0.84, safe: [40, 24, 1040, 1050] };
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
/** Words in lines, as large as they fit in w by h: no word alone on a line, unless it is so long that all would get small */
function setLines(e, words, w, h, max, lh = 1.06) {
  const all = words.flatMap(([text, a, em]) => (text.length > 14 && /.-./.test(text) ? text.split(/(?<=-)/) : [text]).map((x, i) => ({ x, a, em, glue: i > 0 })));
  css(e, { fontSize: 100, lineHeight: String(lh) });
  for (const o of all) { o.s = el(o.em ? "w em" : "w", e, "span"); o.s.textContent = o.x; o.w = o.s.getBoundingClientRect().width / F.scale; }
  const n = all.length, wide = (i, j) => all.slice(i, j).reduce((s, o, k) => s + o.w + (k && !o.glue ? 24 : 0), 0);
  let best = null;
  for (let m = 0; m < 2 ** Math.min(n - 1, 12); m++) {
    const cuts = [0, ...Array.from({ length: n - 1 }, (_, i) => i + 1).filter((i) => (m >> (i - 1)) & 1), n], rows = cuts.slice(1).map((z, i) => [cuts[i], z]), ws = rows.map((r) => wide(...r));
    const px = Math.min(max, (w / Math.max(...ws)) * 98, h / (rows.length * lh)), alone = n > 1 && rows.some(([a, z]) => z - a === 1 && all[a].x.length < 10 && !all[a].glue && !all[z]?.glue);
    const score = px * (alone ? 0.5 : 1) * (1 - 0.12 * (1 - Math.min(...ws) / Math.max(...ws))) * (1 - 0.01 * rows.length);
    if (!best || score > best.score) best = { score, px, rows, alone };
  }
  for (const [a, z] of best.rows) { const l = el("l", e, "span"); all.slice(a, z).forEach((o, k) => { l.append(o.s); o.s.style.marginLeft = k && !o.glue ? ".24em" : 0; }); }
  e.style.fontSize = Math.floor(best.px) + "px"; e.alone = best.alone; return all;
}
const plain = (s) => String(s).split(/\s+/).filter(Boolean).map((x) => [x, 0, 0]);
// ---- the line: one motif, small as progress, large on the full-colour screens
const MOTIF = {
  wave: (u, n) => Math.sin(u * Math.PI * 2 * n) * (0.75 + 0.25 * Math.sin(u * 9 + 1)),
  steps: (u, n) => { const k = u * n * 2, f = Math.floor(k), r = k - f; return 0.9 - 1.8 * ((f + io3(clamp((r - 0.35) / 0.3))) / (n * 2)); },
  peaks: (u, n) => { const k = (u * n) % 1; return (Math.abs(k - 0.5) * 4 - 1) * (0.5 + 0.5 * ((Math.floor(u * n) * 7) % 3) / 2); },
  pulse: (u, n) => { const k = (u * n) % 1; return k < 0.55 ? 0 : k < 0.65 ? -(k - 0.55) * 10 : k < 0.8 ? -1 + (k - 0.65) * 13 : k < 0.9 ? 0.95 - (k - 0.8) * 9.5 : 0; },
  straight: () => 0,
};
const motif = MOTIF[F.line] || MOTIF.wave;
/** The motif as a line in a drawing of its own; draw.js lets it draw itself */
const stroke = (parent, [x0, x1, y, amp], n, colour, width) => {
  const g = document.createElementNS("http://www.w3.org/2000/svg", "svg"), l = document.createElementNS(g.namespaceURI, "path");
  g.append(l); parent.append(g); g.setAttribute("class", "motif"); g.setAttribute("fill", "none");
  for (const [k, v] of Object.entries({ d: trace(x0, x1, y, amp, n), stroke: colour, "stroke-width": width, "stroke-linecap": "round", "stroke-linejoin": "round" })) l.setAttribute(k, v);
  const len = l.getTotalLength(); l.style.strokeDasharray = len; return { l, len };
};
const trace = (x0, x1, y, amp, n) => { let d = ""; for (let i = 0; i <= 240; i++) { const u = i / 240; d += `${i ? "L" : "M"}${mix(x0, x1, u).toFixed(1)} ${(y + amp * motif(u, n)).toFixed(1)}`; } return d; };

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
/** Cuts off wide empty margins, transparent or white (white keeps some, for its tile) */
async function trim(img, w, h) {
  const n = 200, c = document.createElement("canvas"); c.width = c.height = n;
  const g = c.getContext("2d", { willReadFrequently: true }); g.drawImage(img, 0, 0, n, n);
  const d = g.getImageData(0, 0, n, n).data, clear = (i) => d[i + 3] < 20, white = (i) => d[i + 3] > 200 && Math.min(d[i], d[i + 1], d[i + 2]) > 238;
  const corners = [0, n - 1, n * (n - 1), n * n - 1].map((i) => i * 4), empty = corners.every(clear) ? clear : corners.every(white) ? white : null;
  let x0 = n, y0 = n, x1 = 0, y1 = 0;
  if (empty) for (let i = 0; i < n * n; i++) if (!empty(i * 4)) { const x = i % n, y = (i - x) / n; x0 = Math.min(x0, x); x1 = Math.max(x1, x + 1); y0 = Math.min(y0, y); y1 = Math.max(y1, y + 1); }
  if (x1 <= x0) return false;
  const big = Math.max(1, 1200 / Math.max(w, h)), air = empty === white ? 0.14 * Math.min(((x1 - x0) * w) / n, ((y1 - y0) * h) / n) : 0;
  const a = Math.max(0, ((x0 - 1) * w) / n - air), b = Math.max(0, ((y0 - 1) * h) / n - air), W1 = Math.min(w, ((x1 + 1) * w) / n + air) - a, H1 = Math.min(h, ((y1 + 1) * h) / n + air) - b;
  if (W1 > 0.92 * w && H1 > 0.92 * h) return false;
  c.width = Math.round(W1 * big); c.height = Math.round(H1 * big); c.getContext("2d").drawImage(img, -a * big, -b * big, w * big, h * big);
  F.logo.src = c.toDataURL(); return true;
}
/** What the logo needs on the full colour: one colour is redrawn in the text's; one that would drown gets a tile */
async function readLogo(again) {
  if (!F.logo) return;
  const img = new Image(); img.src = F.logo.src;
  try { await img.decode(); } catch { F.logo = null; return; }
  const w = img.naturalWidth || 300, h = img.naturalHeight || 300, c = document.createElement("canvas"); c.width = 96; c.height = 96;
  if (!again && (await trim(img, w, h))) return readLogo(true);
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
```

## film/draw.js

```js
// draw.js: the film at the moment t (film.js made the parts and their places)
/** How far along the line: a step per beat */
const along = (t) => B.reduce((s, b) => s + (0.97 / B.length) * p(t, b.t - 0.1, 0.9), 0.015);
const pointAt = (t) => $("#line").getPointAtLength(along(t) * len);

let view = null; // where the picture is, for check.py
function draw(t) {
  const q = pointAt(t);
  $("#line").style.strokeDashoffset = len * (1 - along(t)); $("#dot").style.transform = `translate(${q.x - 17}px,${q.y - 17}px)`;
  for (const x of items) {
    const on = t >= x.a - 0.001 && t < x.b - 0.001; x.e.style.opacity = 0;
    if (!on) continue;
    const u = p(t, x.a, x.d, x.ease), go = p(t, x.b - x.leave, x.leave, (v) => v * v);
    x.e.style.opacity = (x.d > 0.02 ? clamp((t - x.a) / Math.min(x.d, 0.2) + 0.001) : 1) * (1 - go);
    x.e.style.transform = `translate(${(1 - u) * (x.side || 0)}px,${(1 - u) * x.up - go * 20}px)`;
    (x.parts || []).forEach((e, i) => { const a = x.a + (x.first || 0) + i * (x.step || 0.08); e.style.opacity = clamp((t - a) / 0.2); e.style.transform = `translateY(${(1 - p(t, a, 0.44, (v) => back(v, 1.2))) * 60}px)`; });
    // Said or not yet; the colour stands behind one word at a time, whole
    (x.words || []).forEach((w, i, all) => {
      const next = all[i + 1], now = t >= w.a - 0.02 && t < (next && next.a - w.z < 0.35 ? next.a - 0.02 : w.z + 0.12);
      w.i.style.opacity = now ? 1 : 0; w.s.style.color = now ? x.colours.on : t >= w.a ? x.colours.after : x.colours.soft; w.s.style.transform = `scale(${now ? 1 + 0.05 * (1 - p(t, w.a, 0.22)) : 1})`;
    });
    for (const w of x.hook || []) { const v = p(t, w.a, 0.3, (z) => back(z, 2.2)); w.s.style.color = t < w.a ? x.colours.soft : w.em ? x.colours.em : x.colours.after; w.s.style.transform = `translateY(${(1 - v) * 14}px) scale(${mix(0.95, 1, v)})`; }
    if (x.stroke) x.stroke.l.style.strokeDashoffset = x.stroke.len * (1 - mix(0.12, 1, p(t, x.from, x.for, io3)));
  }
  // (under a colour that opens or a card that comes up, the last picture stays until it is covered)
  const b = B.find((x, i) => x.w && t >= x.t - 0.001 && t < x.t + x.d + (B[i + 1]?.w ? -0.001 : 0.4)), R = Math.hypot(W, H);
  // The brand's colour beside a picture of another shape: it goes back into the dot, or stays until a full colour has covered it
  const g = B.findLast((x) => x.split && t >= x.t - 0.001 && t < x.t + x.d + 0.38), after = g && B[B.indexOf(g) + 1], shutG = g && !after?.split && !(after && isFull(after)) ? p(t, g.t + g.d, 0.3, io3) : 0;
  css($("#ground"), { visibility: g ? "visible" : "hidden", clipPath: shutG ? `circle(${R * (1 - shutG)}px at ${q.x}px ${q.y}px)` : "none" });
  $("#dot").style.opacity = b?.over && (b.split || !b.place) ? 0 : 1;
  $("#card").style.opacity = 0;
  if (b) {
    // From the place of the picture before it to its own: one picture that moves, not a new slide
    const s = t - b.t, go = b.from ? p(s, 0, b.whole ? 0.4 : 0.5, b.whole ? out3 : io3) : 1, u = b.from || !b.t ? 1 : p(s, b.fresh, 0.44, (v) => back(v, 1.1)), part = b.cuts.filter((c) => s >= c - 0.001).length;
    // (an answer comes in line by line: its card grows)
    const lines = b.grow && b.grow.slice(1).reduce((h, y, i) => h + (y - b.grow[i]) * p(s, 0.2 + i * b.step, 0.24), b.grow[0]);
    const box = Object.fromEntries(["x", "y", "w", "h"].map((k) => [k, mix((b.from || b.box)[k], b.box[k], go)])); if (lines) box.h = Math.min(b.box.h, lines * b.box.h * (box.w / b.box.w)); const round = mix(b.from ? b.was ?? b.round : b.round, b.round, go);
    css($("#card"), { left: box.x, top: box.y, width: box.w, height: box.h, borderRadius: round, transform: `translateY(${(1 - u) * 90}px) scale(${mix(0.975, 1, u) * (b.whole && b.place ? 1 + 0.024 * sine(clamp(s / b.d)) : 1)})` });
    $("#card").style.opacity = b.from || !b.t ? 1 : s < b.fresh ? 0 : 1; // (there at once: a frame with nothing in it is seen)
    for (const x of B) if (x.veil) x.veil.style.opacity = x === b ? (b.from && !b.dim ? clamp(s / 0.2) : 1) : 0;
    // The camera (a screen stays whole: its card drifts instead): a slow drift, a small punch-in at every second cut (it hides the jump), or a move to what matters
    const k = lines ? box.w / b.w : Math.max(b.whole ? 0 : b.k, box.w / b.w, box.h / b.h), free = Math.min(b.free, box.h);
    let z = b.whole || b.calm || b.fill ? k * 1.006 : k * (1 + (b.place ? 0.035 : 0.07) * sine(clamp(s / b.d))) * (part % 2 ? 1.1 : 1), [fx, fy] = b.focus;
    if (b.keep) z = Math.max(k, Math.min(z, (0.98 * box.w) / (b.keep[2] * b.w), (0.98 * free) / (b.keep[3] * b.h)));
    let cx = fx * b.w, cy = fy * b.h, my = b.keep || free < box.h * 0.6 ? free / 2 : box.h / 2;
    if (b.zoom) {
      const [x, y, w, h] = b.zoom, v = p(s, b.zoomAt ?? 0.7, 0.8, io3), to = clamp(Math.min(box.w / (w * b.w), free / (h * b.h)) * 0.94, k, k * 4);
      z = z * Math.pow(to / z, v); cx = mix(cx, (x + w / 2) * b.w, v); cy = mix(cy, (y + h / 2) * b.h, v); my = mix(my, free / 2, v);
    }
    const x = clamp(box.w / 2 - cx * z, box.w - b.w * z, 0), low = b.keep && !b.zoom ? free - 12 - (b.keep[1] + b.keep[3]) * b.h * z : 0, y = clamp(Math.min(my - cy * z, low || 1e9), box.h - b.h * z, 0) * (lines ? 0 : 1);
    $("#cam").style.transform = `translate(${x}px,${y}px) scale(${z})`;
    box.y += (1 - u) * 90; // (as it is drawn: it still comes up)
    const see = (r) => [r[0] * b.w * z + x, r[1] * b.h * z + y, (r[0] + (r[2] || 0)) * b.w * z + x, (r[1] + (r[3] || 0)) * b.h * z + y].map((v, i) => Math.round(v + (i % 2 ? box.y : box.x)));
    view = { beat: B.indexOf(b), box: [box.x, box.y, box.x + box.w, box.y + box.h].map(Math.round), all: see([0, 0, 1, 1]), keep: b.keep && !(b.zoom && s > (b.zoomAt ?? 0.7)) ? see(b.keep) : null, over: !!b.over && !b.split, whole: !!b.whole && !(b.zoom && s > (b.zoomAt ?? 0.7)), grows: !!lines && lines < 0.99 };
  } else view = null;
  for (const x of B) (x.marks || []).forEach((e, i) => { e.style.visibility = x === b ? "visible" : "hidden"; e.style.transform = `scaleX(${p(t, x.t + (x.markAt ?? 0.7) + i * 0.3, 0.35, io3)})`; });
  const r = runs.find((x) => t >= x.a - 0.12 && t < x.b + 0.34), full = $("#full");
  full.style.visibility = r ? "visible" : "hidden";
  if (r) {
    const open = r.a <= 0 ? 1 : p(t, r.a - 0.12, 0.5, io3), shut = r.b >= F.dur - 0.01 ? 0 : p(t, r.b - 0.08, 0.42, io3);
    full.style.clipPath = open === 1 && shut === 0 ? "none" : `circle(${R * open * (1 - shut)}px at ${q.x}px ${q.y}px)`;
    $("#big").style.strokeDashoffset = bigLen * (1 - mix(r.a <= 0 ? 0.16 : 0, 1, p(t, r.a, Math.min(2.6, r.b - r.a), io3)));
  }
}
/** check.py: every text that is fully on at t, where it is (in the film's own pixels) and in which colours */
window.probe = async (times) => (await ready, { safe: S.safe, font: drawn(F.fonts.main) && drawn(F.fonts.slant), logo: F.logo && F.logo.how, at: times.map(seen) });
const seen = (t) => {
  draw(t);
  const full = $("#full").style.visibility === "visible" && $("#full").style.clipPath === "none", found = [];
  const see = (e, name) => {
    // (what is drawn: the pieces with letters in them)
    const k = 1 / F.scale, leaves = [e, ...e.querySelectorAll("*")].filter((x) => [...x.childNodes].some((n) => n.nodeType === 3 && n.data.trim()));
    const rs = leaves.map((x) => { const g = document.createRange(); g.selectNodeContents(x); return g.getBoundingClientRect(); });
    if (!rs.length) return;
    const box = [Math.min(...rs.map((r) => r.left)), Math.min(...rs.map((r) => r.top)), Math.max(...rs.map((r) => r.right)), Math.max(...rs.map((r) => r.bottom))].map((v) => Math.round(v * k));
    found.push({ name, text: leaves.map((x) => x.textContent.trim()).join(" "), box, px: Math.round(Math.min(...leaves.map((x) => parseFloat(getComputedStyle(x).fontSize)))), over: e.scrollWidth > e.clientWidth * 1.03 + 2, alone: !!e.alone });
  };
  for (const x of items) if (+x.e.style.opacity > 0.9 && !!x.e.closest("#full") === full) see(x.e, x.e.className || x.e.id);
  return { t, full, found, view: full || +$("#card").style.opacity < 0.9 ? null : view };
};
/** Is the first of these fonts really there? (else the next one is drawn, and nobody sees why) */
const drawn = (list) => { const name = list.split(",")[0].replace(/['"]/g, ""); return [...document.fonts].some((f) => f.family.replace(/['"]/g, "") === name && f.status === "loaded"); };
const root = document.documentElement;
root.lang = F.language;
for (const k of ["paper", "ink", "color", "on", "accent", "line", "card", "edge", "shadow", "lit"]) root.style.setProperty("--" + k, T[k]);
root.style.setProperty("--font", F.fonts.main); root.style.setProperty("--slant", F.fonts.slant);
const ready = (async () => {
  const text = JSON.stringify(F.beats) + "-" + JSON.stringify(F.brand) + F.marks.join("");
  await Promise.all([`700 40px ${F.fonts.main}`, `400 40px ${F.fonts.main}`, `italic 400 40px ${F.fonts.slant}`].map((f) => document.fonts.load(f, text).catch(() => {})));
  await readLogo(); build(); draw(0);
  window.addEventListener("hf-seek", (e) => draw(e.detail.time));
})();
((window.__hf ||= {}).buildReady ||= {}).film = ready;
```
