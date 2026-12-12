// Finding and replacing text in a document, for editFile (documents.ts).
// No SQL and no tools here, only strings. Everything takes time in step
// with the text's length, whatever the text or the search is, or is refused
// past a limit: it runs in the company's object, where one slow call holds
// up the rest.
import { Ints, View, hunksOf, sameLook, sameReading, type Hunk } from "./text-view";

/** Where `find` is in `text`, overlapping places too. Knuth-Morris-Pratt:
 *  indexOf can take length x length on text made for it. */
export function* occurrences(text: string, find: string): Generator<number> {
  const m = find.length;
  if (!m || m > text.length) return;
  const back = new Int32Array(m);
  for (let i = 1, k = 0; i < m; i++) {
    const c = find.charCodeAt(i);
    while (k && find.charCodeAt(k) !== c) k = back[k - 1];
    if (find.charCodeAt(k) === c) k++;
    back[i] = k;
  }
  for (let i = 0, k = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    while (k && find.charCodeAt(k) !== c) k = back[k - 1];
    if (find.charCodeAt(k) === c) k++;
    if (k === m) {
      yield i - m + 1;
      k = back[k - 1];
    }
  }
}

/** The places of one edit: how often it occurs (overlapping places too),
 *  where the first ones are, and the ones to change (none inside the one
 *  before: "aa" in "aaa"), from and to in the view and in the text. */
interface Places {
  view: View;
  oldView: View;
  count: number;
  first: number[];
  from: Ints;
  to: Ints;
  start: Ints;
  end: Ints;
}
const NOBODY_SEES = /^\p{Default_Ignorable_Code_Point}{1,16}|\p{Default_Ignorable_Code_Point}{1,16}$/gu;

function placesIn(text: string, find: string, view: View, oldView: View): Places {
  const out: Places = { view, oldView, count: 0, first: [], from: new Ints(), to: new Ints(), start: new Ints(), end: new Ints() };
  // Characters nobody sees at the ends of oldText: the view hasn't them
  const ends = oldView.text.length < find.length ? (find.match(NOBODY_SEES) ?? []) : [];
  const lead = ends.find((x) => find.startsWith(x)) ?? "";
  const tail = ends.find((x) => find.endsWith(x)) ?? "";
  let free = 0;
  let freeRaw = 0;
  for (const s of occurrences(view.text, oldView.text)) {
    const e = s + oldView.text.length;
    // Not from or to the middle of a piece (one dot of "…")
    if (view.inside(s) || view.inside(e)) continue;
    let start = view.startOf(s);
    let end = view.endOf(e);
    out.count++;
    if (out.first.length < SHOWN) out.first.push(start);
    if (s < free) continue;
    if (lead && start - lead.length >= freeRaw && text.startsWith(lead, start - lead.length)) start -= lead.length;
    if (tail && text.startsWith(tail, end)) end += tail.length;
    out.from.push(s);
    out.to.push((free = e));
    out.start.push(start);
    out.end.push((freeRaw = end));
  }
  return out;
}

/** Where oldText is. Places that look the same count together, also when
 *  one of them is exactly oldText: an agent can't tell them apart. Only
 *  when there are none: what reads the same. null: too large to look. */
function placesOf(text: string, oldText: string): Places | null {
  const find = lf(oldText);
  const look = sameLook(text);
  const wanted = sameLook(find);
  if (!look || !wanted) return null;
  // Only characters nobody sees: exactly those
  if (!wanted.text) return placesIn(text, find, plain(text), plain(find));
  const same = placesIn(text, find, look, wanted);
  if (same.count) return same;
  const reading = sameReading(text);
  const wantedToo = sameReading(find);
  if (!reading || !wantedToo) return null;
  return wantedToo.text ? placesIn(text, find, reading, wantedToo) : same;
}
const lf = (text: string) => text.replace(/\r\n/g, "\n");
const plain = (text: string) => Object.assign(new View(), { text });

/** The glyph's own tail: a variation selector or a joiner after it */
const TAIL = /[\ufe00-\ufe0f\u200d]/;

/** One place with the change in it: what oldText and newText share keeps
 *  the characters the document has. */
function changedPlace(text: string, p: Places, i: number, old: string, now: string, hunks: Hunk[], crlf: boolean): string {
  const s = p.from.at(i);
  const start = p.start.at(i);
  const end = p.end.at(i);
  // A place in old as one in the view; null in the middle of a piece
  const place = (o: number) => {
    const v = p.oldView.placeOf(o);
    return v === null || p.view.inside(s + v) ? null : s + v;
  };
  const out: string[] = [];
  let at = start;
  let done = 0;
  for (let h = 0; h < hunks.length; h++) {
    let { from, to, newFrom, newTo } = hunks[h];
    while (from > done && place(from) === null) from--, newFrom--;
    // Up to a whole piece; into the next change: one with it
    for (;;) {
      const next = hunks[h + 1];
      const max = next ? next.from : old.length;
      while (to < max && place(to) === null) to++, newTo++;
      if (!next || place(to) !== null) break;
      to = next.to;
      newTo = next.newTo;
      h++;
    }
    done = to;
    const a = Math.min(end, Math.max(at, p.view.startOf(place(from) ?? s)));
    let b = a;
    if (to > from) {
      const v = place(to) ?? p.to.at(i);
      b = Math.min(end, Math.max(a, p.view.endOf(v)));
      const next = Math.min(end, p.view.startOf(v));
      while (b < next && TAIL.test(text[b])) b++;
    }
    const add = now.slice(newFrom, newTo);
    out.push(text.slice(at, a), crlf ? add.replace(/\n/g, "\r\n") : add);
    at = b;
  }
  out.push(text.slice(at, end));
  return out.join("");
}

// ---------- Lines ----------

const LINE_MAX = 240;
/** A line for an answer: no control characters, and only the part around
 *  `at` when it is long. */
function shortLine(line: string, at = 0, max = LINE_MAX): string {
  const from = line.length <= max ? 0 : Math.max(0, Math.min(at - Math.floor(max / 3), line.length - max));
  const part = line.slice(from, from + max).replace(/\r$/, "").replace(/[\u0000-\u0008\u000a-\u001f\u007f\u2028\u2029]/g, " ");
  return `${from ? "…" : ""}${part}${from + max < line.length ? "…" : ""}`;
}

/** The text's lines, and the line an offset is in (from 0). */
function lineIndex(text: string) {
  const lines = text.split("\n");
  const starts: number[] = [];
  let at = 0;
  for (const l of lines) {
    starts.push(at);
    at += l.length + 1;
  }
  const lineAt = (offset: number) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  return { lines, starts, lineAt };
}

interface Span {
  start: number;
  end: number;
}
/** The lines around each span, as "12: text", "…" where lines are left
 *  out. Of a long span only its first and last lines. */
function excerpt(text: string, spans: Span[], around = 2): string {
  const { lines, starts, lineAt } = lineIndex(text);
  const show = new Map<number, number>();
  for (const s of spans) {
    const a = lineAt(s.start);
    const b = lineAt(Math.max(s.start, s.end));
    for (const line of a === b ? [a] : [a, b]) {
      for (let i = Math.max(0, line - around); i <= Math.min(lines.length - 1, line + around); i++) if (!show.has(i)) show.set(i, 0);
    }
    // Of a long line: the part where the span starts
    show.set(a, s.start - starts[a]);
  }
  const out: string[] = [];
  let last = -1;
  for (const i of [...show.keys()].sort((x, y) => x - y)) {
    if (last >= 0 && i > last + 1) out.push("…");
    out.push(`${i + 1}: ${shortLine(lines[i], show.get(i))}`);
    last = i;
  }
  return out.join("\n");
}

/** The lines that look most like `find`, when it isn't in the text: by the
 *  pairs of letters its longest line shares with each line. "" for none. */
function nearest(text: string, find: string): string {
  const pairs = (s: string) => {
    const t = s.slice(0, 2000).toLowerCase().replace(/\s+/g, " ").trim();
    const out = new Set<string>();
    for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
    return out;
  };
  const wanted = find.split("\n");
  let key = 0;
  wanted.forEach((l, i) => {
    if (l.trim().length > wanted[key].trim().length) key = i;
  });
  const want = pairs(wanted[key]);
  if (!want.size) return "";
  const { lines, starts } = lineIndex(text);
  let best = -1;
  let score = 0.3;
  lines.forEach((l, i) => {
    const have = pairs(l);
    let both = 0;
    for (const p of have) if (want.has(p)) both++;
    const s = (2 * both) / (have.size + want.size);
    if (s > score) (best = i), (score = s);
  });
  if (best < 0) return "";
  const first = Math.max(0, best - key);
  const last = Math.min(lines.length - 1, first + Math.min(wanted.length, 10) - 1);
  return excerpt(text, [{ start: starts[first], end: starts[last] }, { start: starts[best], end: starts[best] }]);
}

// ---------- Edits ----------

export interface TextEdit {
  oldText: string;
  newText: string;
  replaceAll?: boolean;
}
/** Places shown in one answer */
export const SHOWN = 10;

/** Characters looked through for one call, all edits together: a large
 *  document with 50 edits would hold up the company's object. */
const LOOK_MAX = 20_000_000;
const PLAIN = /^[\x00-\x0c\x0e-\x7f]*$/;

/** The edits in order, each on the result of the one before: the new text,
 *  how many places changed, and the lines around them. Or the first edit
 *  that doesn't fit, and `near`: the lines that help to correct it (the
 *  document's own text, so never in `error`, which is logged). */
export function applyEdits(text: string, edits: TextEdit[], maxLength: number): { text: string; replaced: number; changed: string } | { error: string; near?: string } {
  // Windows line endings stay what they are
  const crlf = text.includes("\r\n") && !/(^|[^\r])\n/.test(text);
  let now = text;
  let replaced = 0;
  let looked = 0;
  let spans: Span[] = [];
  for (const [n, e] of edits.entries()) {
    const no = (why: string, near?: string) => ({ error: `${edits.length > 1 ? `Edit ${n + 1} of ${edits.length}: ` : ""}${why} Nothing was changed.`, ...(near ? { near } : {}) });
    if (e.oldText === e.newText) return no("oldText and newText are the same.");
    looked += PLAIN.test(now) ? now.length / 4 : now.length;
    if (n && looked > LOOK_MAX) return no(`too many edits at once for a document this large: send the first ${n} in one call and the rest in another.`);
    const p = placesOf(now, e.oldText);
    if (!p?.count) {
      const near = nearest(now, e.oldText);
      return no(
        `${p ? "oldText occurs 0 times" : "oldText isn't in the document in exactly this form, and the document is too large to look for it in another"}${n ? " (after the edits before it)" : ""}. ${near ? "The nearest lines are in near: copy the text from there, without the line numbers." : "Nothing looks like it: read the document."}`,
        near
      );
    }
    if (p.count > 1 && !e.replaceAll) {
      const { lineAt } = lineIndex(now);
      const at = [...new Set(p.first.map((s) => lineAt(s) + 1))].join(", ");
      return no(
        `oldText occurs ${p.count} times (line ${at}${p.count > SHOWN ? ", …" : ""}); it must occur once. Add text around it until it does, or set replaceAll: true to change them all.`,
        excerpt(now, p.first.slice(0, 5).map((start) => ({ start, end: start })), 1)
      );
    }
    const exact = crlf ? e.oldText.replace(/\r?\n/g, "\r\n") : e.oldText;
    const add = crlf ? e.newText.replace(/\r?\n/g, "\r\n") : e.newText;
    // Only for a place that isn't exactly oldText: what differs
    let hunks: Hunk[] | null | undefined;
    // Where each place is in the new text
    const starts = new Ints();
    const ends = new Ints();
    const whole: string[] = [];
    let parts: string[] = [];
    let at = 0;
    let length = 0;
    const places = p.start.length;
    for (let i = 0; i < places; i++) {
      const start = p.start.at(i);
      const end = p.end.at(i);
      let put = add;
      if (end - start !== exact.length || !now.startsWith(exact, start)) {
        if (hunks === undefined) hunks = hunksOf(lf(e.oldText), lf(e.newText));
        if (!hunks) {
          return no("oldText isn't exactly the document's text, and newText differs from it in too many places to keep the rest as it is. Copy oldText from near, without the line numbers, or make smaller edits.", excerpt(now, [{ start, end }]));
        }
        put = changedPlace(now, p, i, lf(e.oldText), lf(e.newText), hunks, crlf);
      }
      length += start - at;
      starts.push(length);
      ends.push((length += put.length));
      if (length > maxLength) return no("the document would be too large.");
      parts.push(now.slice(at, start), put);
      at = end;
      if (parts.length > 2000) whole.push(parts.join("")), (parts = []);
    }
    if (length + now.length - at > maxLength) return no("the document would be too large.");
    whole.push(parts.join(""), now.slice(at));
    // Where the earlier changes are now, and the first of these
    const moved = (from: number, end: boolean) => {
      const i = p.start.below(from) - 1;
      if (i < 0) return from;
      return p.end.at(i) > from ? (end ? ends : starts).at(i) : from + ends.at(i) - p.end.at(i);
    };
    spans = spans.map((x) => ({ start: moved(x.start, false), end: moved(x.end, true) }));
    for (let i = 0; i < places && spans.length < SHOWN; i++) spans.push({ start: starts.at(i), end: ends.at(i) });
    now = whole.join("");
    replaced += places;
  }
  if (now === text) return { error: "The edits together leave the document as it was. Nothing was changed." };
  return { text: now, replaced, changed: excerpt(now, spans) };
}
