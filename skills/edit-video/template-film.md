# The template: the parts of the film and their places (film.js)

## film/film.js

```js
// film.js: the parts of the film and their places, from data.js (make.py writes it) with parts.js; draw.js draws them.
const B = F.beats, items = [], isFull = (b) => b.type === "end" || ((b.type === "hook" || b.type === "title") && !b.w);
let len, bigLen, runs = [];
/** Shows an item from a to b: it comes up, stays still, leaves quickly */
const item = (e, a, b, o = {}) => items.push({ e, a, b, up: 40, d: 0.34, ease: out3, leave: 0.13, ...o });

/** Captions: one size in the whole film; only a word too long for its line gets smaller */
function captions() {
  const all = B.flatMap((b) => (b.caps || []).map((c) => {
    const e = el("cap", b.type === "title" && isFull(b) ? $("#fulls") : $("#texts")); css(e, { width: S.talk, fontSize: S.cap });
    const ws = c.words.flatMap(([w, a, z]) => {
      const bits = w.length > 14 && /.-./.test(w) ? w.split(/(?<=-)/) : [w];
      return bits.map((x, i) => { const s = el("w", e, "span"), n = bits.length; el("", s, "i"); el("", s, "b").textContent = x; if (i) s.style.marginLeft = 0; return { s, i: s.firstChild, a: a + ((z - a) * i) / n, z: a + ((z - a) * (i + 1)) / n }; });
    });
    return { b, e, ws, c, long: ws.some((w) => w.s.offsetWidth > S.talk) };
  }));
  const two = S.cap * 1.22 * 2 + 8, px = Math.max(S.cap * 0.84, Math.min(S.cap, ...all.filter((x) => !x.long).map((x) => fit(x.e, S.talk, two, S.cap))));
  for (const x of all) {
    x.e.style.fontSize = px + "px";
    for (const w of x.ws) { const n = w.s.offsetWidth; if (n > S.talk) w.s.style.fontSize = (0.98 * px * S.talk) / n + "px"; }
  }
  for (const b of B) {
    const mine = all.filter((x) => x.b === b);
    b.say = {
      h: Math.max(0, ...mine.map((x) => x.e.offsetHeight)),
      /** On the picture they stand on their last line, else they hang from their first */
      place(x, y, kind, low, left) {
        const [pill, on, soft, after] = kind === "lit" ? [T.pill, T.onPill, T.capSoft, T.lit] : kind === "full" ? [T.on, T.color, T.onSoft, T.on] : [T.color, T.on, T.soft, T.ink];
        for (const m of mine) { css(m.e, { left: x, top: low ? y + b.say.h - m.e.offsetHeight : y, textAlign: left ? "left" : "center" }); for (const w of m.ws) w.i.style.background = pill; item(m.e, m.c.a, m.c.b, { up: 24, d: 0.16, words: m.ws, colours: { on, soft, after } }); }
      },
    };
  }
}
/** The logo with the name beside it, unless the logo is the name */
function sign(parent, w, size) {
  const e = el("sign", parent), l = logo(e, size * 1.3, w * 0.6);
  if (!l || F.logo.ratio < 2) el("", e, "span").textContent = F.brand.name;
  fit(e, w, 999, size); return e;
}
/** The big words of a hook or title in a block x, w; their top or their foot at y */
function words(b, parent, x, w, h, max, y, by, colours, i) {
  const e = el("hook", parent), top = b.type === "title" && !(b.w && b.say.h) ? sign(e, w, tall ? 54 : 44) : null, more = top ? top.offsetHeight + 34 : 0, t = el("t", e);
  css(e, { left: x, width: w, color: colours.after }); if (top) top.style.marginBottom = "34px";
  const ws = setLines(t, b.words, w, h - more, max);
  e.alone = t.alone; const at = by === "foot" ? y - e.offsetHeight : by === "middle" ? y - e.offsetHeight / 2 : y; css(e, { top: at });
  item(e, i ? b.t + 0.02 : -1, b.t + b.d + (isFull(b) && !isFull(B[i + 1] || {}) ? 0.3 : 0), { up: 0, d: 0.01, leave: 0.15, hook: ws, colours, parts: top ? [top] : [], step: 0, first: 0.05 });
  return at;
}

/** In wide: a picture that isn't wide stands at the left, the words beside it */
const beside = (b, r) => { const w = clamp(S.box.h / r, 620, 880), h = b.whole ? Math.min(S.box.h, w * r) : S.box.h; return { x: S.box.x, y: S.box.y + (S.box.h - h) / 2, w, h }; };

function build() {
  css($("#stage"), { width: W, height: H, transform: `scale(${F.scale})` });
  for (const s of ["#run", "#bigs"]) { $(s).setAttribute("width", W); $(s).setAttribute("height", H); }
  for (const s of ["#full", "#ground"]) css($(s), { width: W, height: H });
  const [x0, x1, ly, amp] = S.line, d = trace(x0, x1, ly, amp, 3);
  for (const s of ["#line", "#ghost"]) $(s).setAttribute("d", d);
  $("#ghost").setAttribute("stroke", T.ink); $("#ghost").setAttribute("stroke-opacity", 0.16); $("#line").setAttribute("stroke", T.line);
  $("#big").setAttribute("d", trace(-40, W + 40, H * S.big, H * (tall ? 0.055 : 0.07), 2)); $("#big").setAttribute("stroke", T.on);
  len = $("#line").getTotalLength(); bigLen = $("#big").getTotalLength();
  $("#line").style.strokeDasharray = len; $("#big").style.strokeDasharray = bigLen;
  const on = { soft: T.onSoft, after: T.on, em: T.on }, lit = { soft: T.litSoft, after: T.lit, em: T.pick }, gap = tall ? 56 : 36, side = tall ? 70 : wide ? 120 : 60;
  captions();
  B.forEach((b, i) => {
    const end = b.t + b.d, fresh = i && isFull(B[i - 1]) ? -0.4 : 0, r = b.w ? b.h / b.w : 0; // (it is there already when the colour closes)
    let veil = null; // from where the picture is dark enough for letters
    if (b.type === "hook" || b.type === "title") {
      const under = b.say.h ? b.say.h + gap : 0, foot = (tall ? S.foot - 20 : H - 130) - under;
      if (isFull(b)) {
        const h = H * (S.big - (tall ? 0.09 : 0.1)) - S.safe[1] - 40;
        words(b, $("#fulls"), side, W - 2 * side, h, S[b.type], S.safe[1] + 20 + h / 2, "middle", on, i);
        b.say.place((W - S.talk) / 2, S.foot - b.say.h, "full", true);
      } else if (tall ? r < 1.1 : wide && r > 0.8) {
        // A picture of another shape than the film: beside or above the words, on the brand's colour
        const h = tall ? clamp(W * r, 760, 940) : H, half = beside(b, r);
        b.box = tall ? { x: 0, y: 0, w: W, h } : b.whole ? half : { x: 0, y: 0, w: W * 0.46, h }; b.split = true;
        const from = tall ? side : b.box.x + b.box.w + 80, w = W - side - from;
        const room = tall ? foot - h - 70 : 700;
        words(b, $("#texts"), from, w, room, tall ? S.hook : S.title, tall ? h + 70 : H * 0.46, tall ? "top" : "middle", on, i);
      } else {
        const w = Math.min(W - 2 * side, wide ? 1400 : 1e9);
        // (as large as they can be without covering what focus keeps, with the camera a little closer)
        const k = Math.max(W / b.w, H / b.h), head = b.keep ? Math.max(H - (1 - b.keep[1] - b.keep[3]) * b.h * k * 1.24, b.keep[3] * b.h * k) + 30 : 0;
        b.box = { x: 0, y: 0, w: W, h: H }; veil = words(b, $("#texts"), side, w, clamp(foot - head, H * 0.13, H * (tall ? 0.4 : 0.5)), S.hook, foot, "foot", lit, i);
      }
      if (b.w) {
        b.say.place(b.split && wide ? b.box.x + b.box.w + 80 : (W - S.talk) / 2, foot + gap, b.split ? "full" : "lit", true, b.split && wide);
        b.round = b.split && wide && b.whole ? 40 : 0;
        const o = stroke($("#texts"), [b.split && wide ? b.box.x + b.box.w + 80 : -20, W + 20, H * (tall ? 0.91 : 0.925), H * (tall ? 0.028 : 0.032)], 2, b.split ? T.on : T.lit, tall ? 11 : 9);
        item(o.l.parentNode, i ? b.t : -1, end, { up: 0, d: 0.01, leave: 0.15, stroke: o, from: b.t, for: b.d });
      }
    }
    if (b.type === "end") {
      const e = $("#end"), w = W - 2 * side, l = logo(e, tall ? 250 : 180, w * 0.66), parts = l ? [l] : [];
      css(e, { width: w, left: (W - w) / 2, gap: tall ? 46 : 26 });
      const say = (cls, text, size, lines) => { if (!text) return; const x = el(cls, e); parts.push(x); if (lines) return setLines(x, plain(text), w, H * 0.26, size, 1.1), (e.alone ||= x.alone); x.textContent = text; fit(x, w, H * 0.26, size); };
      if (!l || F.logo.ratio < 2) say("n", F.brand.name, l ? S.end * 0.58 : S.title * 0.95);
      say("s", F.brand.slogan, l ? S.end : S.end * 0.86, true); say("a", F.brand.address, S.end * 0.62);
      css(e, { top: Math.max(S.safe[1], H * (tall ? 0.4 : 0.42) - e.offsetHeight / 2) });
      item(e, b.t + 0.02, 1e9, { up: 0, d: 0.01, parts, step: 0.08, first: 0.06 });
    }
    if (b.type === "clip" || b.type === "card") {
      const box = { ...S.box }, card = b.type === "card", say = b.quote || b.label, talks = b.say.h > 0;
      const aside = wide && (card && !b.w ? talks : r > 0.8 && (talks || say)), tw = aside || !wide ? S.talk : 1100;
      let sayE = null, sayH = 0, pe = null;
      if (say) { sayE = el("say", $("#texts")); css(sayE, { width: tw }); sayE.textContent = b.quote ? F.marks[0] + b.quote + F.marks[1] : b.label; fit(sayE, tw, tall ? 330 : 190, S.say); sayH = sayE.offsetHeight; }
      const texts = b.say.h + sayH + (talks && sayH ? gap * 0.6 : 0);
      if (aside) Object.assign(box, card ? { w: 880 } : beside(b, r));
      // On the picture, but not on a piece of screen: letters over letters
      let over = !aside && !!b.w && (card || (texts > 0 && !(b.whole && !wide)));
      if (b.w && !aside) {
        const ideal = box.w * r, room = S.foot - box.y - texts - gap;
        if (wide) { if (b.whole || r > 0.7) { box.w = Math.min(box.w, box.h / r); box.x = (W - box.w) / 2; } }
        else if (!card && texts && (b.whole || ideal <= room)) { over = false; box.h = b.whole ? Math.min(ideal, room) : room; box.y += (S.foot - box.y - box.h - gap - texts) * 0.5; }
        else if (over && !card && !b.whole && r < 0.9) { over = false; box.h = room; }
        else box.h = b.whole && !card ? Math.min(box.h, ideal) : box.h;
      }
      const foot = Math.min(S.foot, box.y + box.h - 44), left = aside ? box.x + box.w + 80 : (W - tw) / 2, capX = aside ? left : (W - S.talk) / 2;
      let y = aside ? H * 0.5 + 20 - texts / 2 : over ? foot - texts : card ? foot - texts : box.y + box.h + gap;
      if (over) veil = y;
      const kind = over && !(card && !b.w) ? "lit" : "paper";
      const top = y;
      if (sayE) { css(sayE, { left, top: y, textAlign: aside ? "left" : "center", color: kind === "lit" ? T.lit : T.accent }); y += sayH + gap * 0.6; item(sayE, b.t + (b.sayAt ?? 0.45), end, { up: 56, d: 0.42, ease: back }); }
      b.say.place(capX, y, kind, over, aside);
      if (card) {
        pe = el("paper", $("#texts")); $("#texts").prepend(pe); const on = !!b.w, pad = tall ? 84 : 64, w = on ? Math.min(box.w - 80, wide ? 1000 : 1e9) : box.w, inner = w - 2 * pad, k = tall ? 1 : 0.76;
        css(pe, { left: on ? box.x + 40 : box.x, width: w, height: on ? "auto" : box.h, padding: pad });
        const room = (aside ? box.h - pad : (talks ? top - gap : foot) - box.y) - pad, add = (cls, text, size) => { if (!text) return null; const x = el(cls, pe, "span"); x.textContent = text; x.style.fontSize = size * k + "px"; return x; };
        const group = el("g", pe), kick = add("k", b.kicker, 66), num = add("n", b.number, on ? 230 : 430), h = b.title ? el("h", group, "span") : null, p2 = add("p", b.text, 60);
        for (const x of [kick, num, h, p2]) if (x) group.append(x);
        if (h) { setLines(h, plain(b.title), inner, room * (num ? 0.42 : 0.6), (on ? 110 : 160) * k, 1.08); pe.alone = h.alone; }
        for (const x of [kick, num, p2]) if (x) fit(x, inner, 9999, parseFloat(x.style.fontSize));
        const parts = [kick, num, h, p2].filter(Boolean);
        for (let n = 0; n < 16 && group.offsetHeight > room; n++) for (const x of parts) x.style.fontSize = parseFloat(x.style.fontSize) * 0.94 + "px";
        if (on) { const ph = pe.offsetHeight; css(pe, { top: (talks ? top - gap : foot) - ph }); veil = foot - ph; }
        else {
          css(pe, { top: box.y }); const free = room - group.offsetHeight;
          css(group, { position: "absolute", left: pad, width: inner, top: pad + free * (tall ? 0.46 : talks ? 0.5 : 0.36) });
          // The line draws itself where the card is empty
          const ly = tall ? (talks ? 0 : box.h - 170) : free > 200 ? box.h - 110 : 0;
          if (ly) { const o = stroke(pe, [pad, box.w - pad, ly, tall ? 70 : 40], 2, T.line, tall ? 13 : 10); pe.stroke = o; }
        }
        item(pe, b.t + fresh, end, { up: 90, d: 0.46, ease: (u) => back(u, 1.1), parts, first: 0.12, step: 0.09, stroke: pe.stroke, from: b.t + 0.2, for: Math.min(2.2, b.d - 0.3) });
      }
      b.place = box; b.fresh = fresh; b.round = tall ? 52 : 40;
      if (b.w) b.box = box;
    }
    if (b.w) {
      const q = B[i - 1]; b.fresh = fresh; b.from = q?.box; b.was = q?.round; b.k = Math.max(b.box.w / b.w, b.box.h / b.h); b.free = veil === null ? b.box.h : veil - b.box.y;
      // What focus keeps is under the words: closer by, the picture can go up
      if (b.keep && b.free < b.box.h) b.k = Math.max(b.k, Math.min(b.k * 1.3, (b.box.h - b.free + 24) / Math.max(0.01, 1 - b.keep[1] - b.keep[3]) / b.h, (0.98 * b.box.w) / (b.keep[2] * b.w), (0.98 * b.free) / (b.keep[3] * b.h)));
      b.dim = !!q?.w && q.free < q.box.h; b.over = veil !== null || !!b.split;
      b.marks = (b.mark || []).map((m) => { const e = el("mark", $("#cam")); css(e, { left: m[0] * b.w - 8, top: m[1] * b.h - 4, width: m[2] * b.w + 16, height: m[3] * b.h + 8 }); return e; });
      b.veil = el("veil", $("#card"));
      if (veil !== null) {
        const at = (y) => clamp(((y - b.box.y) / b.box.h) * 100, 0, 100).toFixed(1) + "%", c = (a) => (b.place ? T.night : T.shade) + Math.round(a * 255).toString(16).padStart(2, "0"), top = b.place ? 0 : 0.14, ramp = tall ? 340 : 220, A = b.place ? T.dim : T.veil;
        b.veil.style.background = `linear-gradient(${c(top)} 0%, ${c(top)} ${at(veil - ramp)}, ${c(mix(top, A, 0.42))} ${at(veil - ramp * 0.45)}, ${c(A)} ${at(veil - 10)}, ${c(A)} ${at(S.foot + 20)}, ${c(b.place ? A * 0.9 : A)} 100%)`;
      }
    }
    // A tag stands on the edge of what it is about, and goes with it
    if (b.tag && b.place) { const e = el("tag", $("#texts")); e.textContent = b.tag; css(e, { left: b.place.x + (tall ? 44 : 36), top: b.place.y - (tall ? 52 : 36) }); const q = B[i - 1]?.tag === b.tag; item(e, q ? b.t : b.t + 0.35, end, { up: 30, d: q ? 0.01 : 0.36, ease: (u) => back(u, 1.8), leave: B[i + 1]?.tag === b.tag ? 0.001 : 0.13 }); }
  });
  css($("#cam"), { width: F.base[0], height: F.base[1] });
  // Runs of full-colour screens: each opens from the line's dot and falls back into it
  for (const b of B) { const r = runs.at(-1); if (!isFull(b)) continue; if (r && Math.abs(r.b - b.t) < 0.01) r.b = b.t + b.d; else runs.push({ a: b.t, b: b.t + b.d }); }
}
```
