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
  if (!i) for (const o of ws) if (o.s.parentNode === ws[0].s.parentNode) o.a = -1; // (the film's first frame is its thumbnail: its first line is full)
  e.alone = t.alone; const at = by === "foot" ? y - e.offsetHeight : by === "middle" ? y - e.offsetHeight / 2 : y; css(e, { top: at }); b.under = at + e.offsetHeight;
  b.big = e; item(e, i ? b.t : -1, b.t + b.d + (isFull(b) && !isFull(B[i + 1] || {}) ? 0.3 : 0), { up: 0, d: 0.01, leave: 0.15, hook: ws, colours, parts: top ? [top] : [], step: 0, first: 0.05 });
  return at;
}

/** In wide: a person's picture that isn't wide stands at the left, the words beside it */
const beside = (r) => ({ x: S.box.x, y: S.box.y, w: clamp(S.box.h / r, 620, 880), h: S.box.h });
/** A screen is always shown whole: as large as it fits in a, with room for words beside it (side) or under it, never over it */
function screen(r, a, side, under, gap) {
  const w = side ? Math.min(a.w - side - 80, a.h / r) : 0, h = Math.min(a.h - (under && under + gap), a.w * r);
  if (w * w * r > (h * h) / r) return { x: a.x, y: a.y + (a.h - w * r) / 2, w, h: w * r, aside: true, words: { x: a.x + w + 80, y: a.y, w: a.w - w - 80, h: a.h } };
  return { x: a.x + (a.w - h / r) / 2, y: a.y, w: h / r, h, words: { x: a.x, y: a.y + h + gap, w: a.w, h: a.h - h - gap } };
}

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
      } else if (b.whole || (tall ? r < 1.1 : wide && r > 0.8)) {
        // A screen, or a picture of another shape than the film: beside or above the words, on the brand's colour
        const h = clamp(W * r, 760, 940), end = foot + under, flush = tall && (!b.whole || (r > 0.7 && r < 0.9)), y = tall ? 170 : wide ? 90 : 60;
        const R = flush ? { x: 0, y: 0, w: W, h: b.whole ? W * r : h, words: { x: side, y: (b.whole ? W * r : h) + 70, w: W - 2 * side, h: end - (b.whole ? W * r : h) - 70 } }
          : b.whole ? screen(r, { x: side - 20, y, w: W - 2 * side + 40, h: end - y }, tall ? 0 : under ? wide && S.talk : wide ? 680 : 440, (tall ? 430 : under ? 220 : 300) + under, tall ? 70 : 44)
          : { x: 0, y: 0, w: W * 0.46, h: H, aside: true, words: { x: W * 0.46 + 80, y: 90, w: W * 0.54 - 80 - side, h: end - 90 } };
        const A = R.words, room = A.h - under;
        b.box = { x: R.x, y: R.y, w: R.w, h: R.h }; b.split = true; b.round = flush || !b.whole ? 0 : 40; b.lineX = R.aside ? A.x : -20;
        words(b, $("#texts"), R.aside ? A.x : side, R.aside ? A.w : W - 2 * side, room, tall ? S.hook : S.title, tall ? A.y : A.y + room / 2, tall ? "top" : "middle", on, i);
        const d = tall && b.whole && !flush ? Math.max(0, end - under - b.under) / 2 : 0; // (screen and words as one group in the middle)
        if (d) { b.box.y += d; b.under += d; css(b.big, { top: parseFloat(b.big.style.top) + d }); }
        b.say.place(R.aside ? A.x : (W - S.talk) / 2, b.under + gap, "full", false, R.aside);
      } else {
        const w = Math.min(W - 2 * side, wide ? 1400 : 1e9);
        // (as large as they can be without covering what focus keeps, with the camera a little closer)
        const k = Math.max(W / b.w, H / b.h), head = b.keep ? Math.max(H - (1 - b.keep[1] - b.keep[3]) * b.h * k * 1.24, b.keep[3] * b.h * k) + 30 : 0;
        b.box = { x: 0, y: 0, w: W, h: H }; veil = words(b, $("#texts"), side, w, clamp(foot - head, H * 0.13, H * (tall ? 0.4 : 0.5)), S.hook, foot, "foot", lit, i);
      }
      if (b.w) {
        if (!b.split) b.say.place((W - S.talk) / 2, foot + gap, "lit", true);
        const o = stroke($("#texts"), [b.split ? b.lineX : -20, W + 20, H * (tall ? 0.91 : 0.925), H * (tall ? 0.028 : 0.032)], 2, b.split ? T.on : T.lit, tall ? 11 : 9);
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
      let box = { ...S.box }; const card = b.type === "card", say = b.quote || b.label, talks = b.say.h > 0;
      let aside = wide && !b.whole && (card && !b.w ? talks : r > 0.8 && (talks || say)), tw = aside || b.whole || !wide ? S.talk : 1100;
      let sayE = null, sayH = 0, pe = null;
      const drop = b.tag && b.whole ? 50 : 0, a = { ...S.box, y: S.box.y + drop, h: S.foot - S.box.y - drop }, more = talks ? b.say.h + gap : 0;
      // (under a screen the quote is as large as the screen leaves room for)
      const least = tall ? 330 : 190, room = b.whole && !card && !wide ? a.h - a.w * r - gap - more : 0, sayMax = [clamp(room, least, tall ? 640 : 330), S.say * (1 + 0.7 * clamp((room - least) / 200))];
      if (say) { sayE = el("say", $("#texts")); css(sayE, { width: tw }); sayE.textContent = b.quote ? F.marks[0] + b.quote + F.marks[1] : b.label; fit(sayE, tw, ...sayMax); sayH = sayE.offsetHeight; }
      const texts = b.say.h + sayH + (talks && sayH ? gap * 0.6 : 0);
      if (aside) Object.assign(box, card ? { w: 880 } : beside(r));
      // A screen: whole, with room under or beside it for what is said, quoted or on the card
      // (in vertical the line is at the top and the apps' names at the foot: a little under the middle looks like the middle)
      const low = tall ? 0.66 : 0.5, R = b.whole ? screen(r, a, !wide ? 0 : card ? (talks ? Math.max(720, S.talk) : 720) : (texts || b.ask) && S.talk, card ? (tall ? 460 : 320) + more : b.ask ? (tall ? 560 : 330) : texts, gap) : null;
      if (R) { box = { x: R.x, y: R.y, w: R.w, h: R.h }; aside = !!R.aside; if (!card && !aside && !b.ask) box.y += (a.h - box.h - (texts && texts + gap)) * low; }
      if (b.ask) {
        // A question by voice: its words large, by its bubble
        // (now and then on the brand's colour, so that four questions aren't four times the same picture)
        const A = R.words, last = B.slice(0, i).findLast((x) => x.ask); b.split = !!last && !last.split && !isFull(B[i - 1]) && !B[i - 1].split;
        words(b, $("#texts"), A.x + 20, A.w - 40, A.h, S.title * (tall ? 1.2 : 1.1), 0, "top", b.split ? on : { soft: T.soft, after: T.ink, em: T.ink }, i);
        const h = b.under, free = a.h - box.h - gap - h; if (!aside) box.y += free * low;
        css(b.big, { top: aside ? H / 2 + 20 - h / 2 : box.y + box.h + gap });
      }
      // On the picture, but not on a piece of screen: letters over letters
      let over = !aside && !!b.w && !R && (card || texts > 0);
      if (b.w && !aside && !R) {
        const ideal = box.w * r, room = S.foot - box.y - texts - gap;
        if (wide) { if (r > 0.7) { box.w = Math.min(box.w, box.h / r); box.x = (W - box.w) / 2; } }
        else if (!card && texts && ideal <= room) { over = false; box.h = room; }
        else if (over && !card && r < 0.9) { over = false; box.h = room; }
      }
      const foot = Math.min(S.foot, box.y + box.h - 44), left = aside ? box.x + box.w + 80 : (W - tw) / 2, capX = aside && !(R && card) ? left : (W - S.talk) / 2;
      let y = aside ? H * 0.5 + 20 - texts / 2 : over ? foot - texts : card ? foot - texts : box.y + box.h + gap;
      if (over) veil = y;
      const kind = over && !(card && !b.w) ? "lit" : "paper";
      const top = y;
      if (sayE) { css(sayE, { left, top: y, textAlign: aside ? "left" : "center", color: kind === "lit" ? T.lit : T.accent }); y += sayH + gap * 0.6; item(sayE, b.t + (b.sayAt ?? 0.45), end, { up: 56, d: 0.42, ease: back }); }
      if (!(R && card)) b.say.place(capX, y, kind, over, aside);
      if (card) {
        pe = el("paper", $("#texts")); $("#texts").prepend(pe); const on = !!b.w, pad = on && !R && b.keep ? (tall ? 60 : 40) : R ? (tall ? 60 : 48) : tall ? 84 : 64, w = R ? R.words.w : on ? Math.min(box.w - 80, wide ? 1000 : 1e9) : box.w, inner = w - 2 * pad, k = tall ? 1 : 0.76;
        css(pe, { left: R ? R.words.x : on ? box.x + 40 : box.x, width: w, height: on ? "auto" : box.h, padding: pad });
        // (over a person: only as high as leaves the head free, with the camera closer)
        const head = on && !R && b.keep ? box.y + box.h - (1 - b.keep[1] - b.keep[3]) * b.h * Math.max(box.w / b.w, box.h / b.h) * 1.26 : 0;
        const room = R ? R.words.h - more - 2 * pad : head ? Math.max(tall ? 260 : 170, (talks ? top - gap : foot) - head - 24 - 2 * pad) : (aside ? box.h - pad : (talks ? top - gap : foot) - box.y) - pad, add = (cls, text, size) => { if (!text) return null; const x = el(cls, pe, "span"); x.textContent = text; x.style.fontSize = size * k + "px"; return x; };
        const group = el("g", pe), kick = add("k", b.kicker, 66), num = add("n", b.number, on ? 230 : 430), h = b.title ? el("h", group, "span") : null, p2 = add("p", b.text, 60);
        for (const x of [kick, num, h, p2]) if (x) group.append(x);
        // (a low card: the number beside the title)
        const low = head && !tall && num && h && !kick && !p2;
        if (low) css(group, { display: "flex", alignItems: "center", gap: 44 });
        const row = low ? num.offsetWidth + 44 : 0;
        if (h) { setLines(h, plain(b.title), inner - row, row ? 150 : Math.max(tall ? 230 : 150, room * (num ? 0.42 : b.text ? 0.6 : 0.75)), (on ? 110 : 160) * k, 1.08); pe.alone = h.alone; }
        for (const x of [kick, num, p2]) if (x) if (!row) fit(x, inner, 9999, parseFloat(x.style.fontSize));
        const parts = [kick, num, h, p2].filter(Boolean);
        for (let n = 0; n < 16 && group.offsetHeight > room; n++) for (const x of parts) x.style.fontSize = parseFloat(x.style.fontSize) * 0.94 + "px";
        if (R) {
          // (the screen, the card and the captions as one group in the middle)
          const ph = pe.offsetHeight, y = aside ? a.y + (a.h - ph - more) / 2 : (box.y += (a.h - box.h - gap - ph - more) / 2) + box.h + gap;
          css(pe, { top: y }); b.say.place(aside ? R.words.x : (W - S.talk) / 2, y + ph + gap, "paper", false, aside);
        } else if (on) { const ph = pe.offsetHeight; css(pe, { top: (talks ? top - gap : foot) - ph }); veil = foot - ph; }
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
      const q = B[i - 1]; b.fresh = fresh; b.from = q?.box;
      // (between shapes that are too different a cut looks better than a card that changes its shape)
      if (b.from && !b.ask && !b.grow) { const f = b.from, w = b.whole ? Math.min(f.w, f.h / r) / b.box.w : f.w / b.box.w, h = b.whole ? 1 : f.h / b.box.h; if (Math.min(w, h) < 0.6 || Math.max(w, h) > 1.7) b.from = undefined; }
      // (a screen keeps its own shape on the way, else its sides would fall off; a question starts where the one before it stood)
      if (b.grow && b.from) b.from = { ...b.from, h: b.from.w * r };
      else if (b.whole && b.from) { const f = b.from, w = Math.min(f.w, f.h / r), h = w * r; b.from = { x: f.x + (f.w - w) / 2, y: f.y + (b.ask ? 0 : (f.h - h) / 2), w, h }; }
      b.was = q?.round; b.k = Math.max(b.box.w / b.w, b.box.h / b.h); b.free = veil === null ? b.box.h : veil - b.box.y;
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
    if (b.tag && b.place) { const e = el("tag", $("#texts")); e.textContent = b.tag; css(e, { left: b.place.x + (tall ? 44 : 36), top: b.place.y - (b.whole ? 78 : tall ? 52 : 36) }); const q = B[i - 1]?.tag === b.tag; item(e, q ? b.t : b.t + 0.35, end, { up: 30, d: q ? 0.01 : 0.36, ease: (u) => back(u, 1.8), leave: B[i + 1]?.tag === b.tag ? 0.001 : 0.13 }); }
  });
  css($("#cam"), { width: F.base[0], height: F.base[1] });
  // Runs of full-colour screens: each opens from the line's dot and falls back into it
  for (const b of B) { const r = runs.at(-1); if (!isFull(b)) continue; if (r && Math.abs(r.b - b.t) < 0.01) r.b = b.t + b.d; else runs.push({ a: b.t, b: b.t + b.d }); }
}
```
