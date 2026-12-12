// Finding and replacing text in a document, for editFile (documents.ts).
// No SQL and no tools here, only strings. Everything takes
// time in step with the text's length, whatever the text or the search is:
// it runs in the company's object, where one slow call holds up the rest.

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

/** The text as an agent read it: readFile gives outside text through
 *  cleanUntrusted (cards.ts: "…" as "...", no invisible characters, ">>>"
 *  as "> > >"), and an agent writes \n for \r\n. from and to: for each
 *  character, the piece of the text it stands for. */
export function asRead(text: string): { text: string; from: number[]; to: number[] } {
  const from: number[] = [];
  const to: number[] = [];
  const out: string[] = [];
  const same = (a: number, b: number) => {
    out.push(text.slice(a, b));
    for (let i = a; i < b; i++) from.push(i), to.push(i + 1);
  };
  let at = 0;
  for (const m of text.matchAll(/\r\n|<{3,}|>{3,}|[^\p{M}\r\n]\p{M}+|[^\x00-\x7f]/gu)) {
    const raw = m[0];
    const read = raw === "\r\n" ? "\n" : /^[<>]/.test(raw) && !/[^<>]/.test(raw) ? raw.split("").join(" ") : raw.normalize("NFKC").replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "");
    if (read === raw) continue;
    same(at, m.index);
    at = m.index + raw.length;
    out.push(read);
    for (let i = 0; i < read.length; i++) from.push(m.index), to.push(at);
  }
  same(at, text.length);
  return { text: out.join(""), from, to };
}

interface Places {
  starts: number[];
  ends: number[];
}
/** Where `find` is: exactly, else as the agent read the text. */
function placesOf(text: string, find: string): Places {
  const starts = [...occurrences(text, find)];
  if (starts.length) return { starts, ends: starts.map((s) => s + find.length) };
  const read = asRead(text);
  const wanted = asRead(find).text;
  const out: Places = { starts: [], ends: [] };
  for (const s of occurrences(read.text, wanted)) {
    const e = s + wanted.length;
    // Not from or to the middle of a piece (one dot of "…")
    if ((s > 0 && read.from[s - 1] === read.from[s]) || (e < read.from.length && read.from[e] === read.from[e - 1])) continue;
    out.starts.push(read.from[s]);
    out.ends.push(read.to[e - 1]);
  }
  return out;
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

/** The edits in order, each on the result of the one before: the new text,
 *  how many places changed, and the lines around them. Or the first edit
 *  that doesn't fit, and `near`: the lines that help to correct it (the
 *  document's own text, so never in `error`, which is logged). */
export function applyEdits(text: string, edits: TextEdit[], maxLength: number): { text: string; replaced: number; changed: string } | { error: string; near?: string } {
  // Windows line endings stay what they are
  const crlf = text.includes("\r\n") && !/(^|[^\r])\n/.test(text);
  let now = text;
  let replaced = 0;
  let spans: Span[] = [];
  for (const [n, e] of edits.entries()) {
    const no = (why: string, near?: string) => ({ error: `${edits.length > 1 ? `Edit ${n + 1} of ${edits.length}: ` : ""}${why} Nothing was changed.`, ...(near ? { near } : {}) });
    if (e.oldText === e.newText) return no("oldText and newText are the same.");
    const { starts, ends } = placesOf(now, e.oldText);
    if (!starts.length) {
      const near = nearest(now, e.oldText);
      return no(`oldText occurs 0 times${n ? " (after the edits before it)" : ""}. ${near ? "The nearest lines are in near: copy the text from there, without the line numbers." : "Nothing looks like it: read the document."}`, near);
    }
    if (starts.length > 1 && !e.replaceAll) {
      const { lineAt } = lineIndex(now);
      const at = [...new Set(starts.slice(0, SHOWN).map((s) => lineAt(s) + 1))].join(", ");
      return no(
        `oldText occurs ${starts.length} times (line ${at}${starts.length > SHOWN ? ", …" : ""}); it must occur once. Add text around it until it does, or set replaceAll: true to change them all.`,
        excerpt(now, starts.slice(0, 5).map((start) => ({ start, end: start })), 1)
      );
    }
    const add = crlf ? e.newText.replace(/\r?\n/g, "\r\n") : e.newText;
    // The places to change: none inside the one before ("aa" in "aaa")
    const s: number[] = [];
    const t: number[] = [];
    let length = now.length;
    for (let i = 0, end = 0; i < starts.length; i++) {
      if (starts[i] < end) continue;
      s.push(starts[i]);
      t.push((end = ends[i]));
      length += add.length - (ends[i] - starts[i]);
    }
    if (length > maxLength) return no("the document would be too large.");
    const whole: string[] = [];
    let parts: string[] = [];
    let at = 0;
    for (let i = 0; i < s.length; i++) {
      parts.push(now.slice(at, s[i]), add);
      at = t[i];
      if (parts.length > 2000) whole.push(parts.join("")), (parts = []);
    }
    whole.push(parts.join(""), now.slice(at));
    // Where the earlier changes are now, and the first of these
    const moved = (p: number, end: boolean) => {
      let by = 0;
      for (let i = 0; i < s.length && s[i] < p; i++) {
        if (t[i] > p) return s[i] + by + (end ? add.length : 0);
        by += add.length - (t[i] - s[i]);
      }
      return p + by;
    };
    spans = spans.map((x) => ({ start: moved(x.start, false), end: moved(x.end, true) }));
    for (let i = 0, by = 0; i < s.length && spans.length < SHOWN; i++) {
      spans.push({ start: s[i] + by, end: s[i] + by + add.length });
      by += add.length - (t[i] - s[i]);
    }
    now = whole.join("");
    replaced += s.length;
  }
  if (now === text) return { error: "The edits together leave the document as it was. Nothing was changed." };
  return { text: now, replaced, changed: excerpt(now, spans) };
}
