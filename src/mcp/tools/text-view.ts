// How an agent may have written down text it read in a document, for
// editFile (text-edit.ts): \n for \r\n, a space for a no-break one, without
// the characters nobody sees. A view is the text in that form, with where
// each changed piece came from, so that a change made on the view goes into
// the text itself and everything else keeps its own characters.

/** Numbers without the memory of an array of them */
export class Ints {
  private a = new Int32Array(64);
  length = 0;
  push(n: number) {
    if (this.length === this.a.length) {
      const b = new Int32Array(this.length * 2);
      b.set(this.a);
      this.a = b;
    }
    this.a[this.length++] = n;
  }
  at(i: number) {
    return this.a[i];
  }
  /** How many are below n (or: not above it); they go up */
  below(n: number, orSame = false): number {
    let lo = 0;
    let hi = this.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.a[mid] < n || (orSame && this.a[mid] === n)) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
}

/** The pieces that read differently: [from, to) in the text, [from, to) in
 *  the view (nothing, for a character left out) */
export class View {
  text = "";
  private rawFrom = new Ints();
  private rawTo = new Ints();
  private from = new Ints();
  private to = new Ints();

  get pieces() {
    return this.from.length;
  }
  add(rawFrom: number, rawTo: number, from: number, to: number) {
    this.rawFrom.push(rawFrom);
    this.rawTo.push(rawTo);
    this.from.push(from);
    this.to.push(to);
  }
  /** Is this place in the view in the middle of a piece? */
  inside(p: number): boolean {
    const k = this.from.below(p) - 1;
    return k >= 0 && this.to.at(k) > p;
  }
  /** Where the character before this place ends in the text */
  endOf(p: number): number {
    const k = this.from.below(p) - 1;
    return k < 0 ? p : this.rawTo.at(k) + p - this.to.at(k);
  }
  /** Where the character after this place starts in the text */
  startOf(p: number): number {
    const k = this.to.below(p, true) - 1;
    return k < 0 ? p : this.rawTo.at(k) + p - this.to.at(k);
  }
  /** The place in the view of a place in the text; null inside a piece */
  placeOf(raw: number): number | null {
    const k = this.rawFrom.below(raw) - 1;
    if (k < 0) return raw;
    return this.rawTo.at(k) > raw ? null : this.to.at(k) + raw - this.rawTo.at(k);
  }
}

/** A view longer than this isn't made (one character can read as 18) */
const VIEW_MAX = 4_000_000;

function viewOf(text: string, pieces: RegExp, read: (raw: string) => string): View | null {
  const v = new View();
  const whole: string[] = [];
  let parts: string[] = [];
  let at = 0;
  let length = 0;
  for (const m of text.matchAll(pieces)) {
    const raw = m[0];
    const s = read(raw);
    if (s === raw) continue;
    parts.push(text.slice(at, m.index), s);
    length += m.index - at;
    at = m.index + raw.length;
    v.add(m.index, at, length, length + s.length);
    length += s.length;
    if (length > VIEW_MAX) return null;
    if (parts.length > 4000) whole.push(parts.join("")), (parts = []);
  }
  if (!v.pieces) v.text = text;
  else whole.push(parts.join(""), text.slice(at)), (v.text = whole.join(""));
  return v.text.length > VIEW_MAX ? null : v;
}

/** Same look, same view: line endings, kinds of space, characters nobody
 *  sees. Two places alike here can't be told apart by reading. */
export const sameLook = (text: string) =>
  viewOf(text, /\r\n|[   -   　]|\p{Default_Ignorable_Code_Point}+/gu, (raw) => (raw === "\r\n" ? "\n" : /^\p{Zs}$/u.test(raw) ? " " : ""));

/** Looser, when nothing looks the same: also "..." for "…", "TM" for "™",
 *  "> > >" for ">>>" (as an AI types them, and as a chat may
 *  still have them from when readFile used cleanUntrusted). */
export const sameReading = (text: string) =>
  viewOf(text, /\r\n|<{3,}|>{3,}|[^\p{M}\r\n]\p{M}+|[^\x00-\x7f]/gu, (raw) =>
    raw === "\r\n" ? "\n" : /^(<<<+|>>>+)$/.test(raw) ? raw.split("").join(" ") : raw.normalize("NFKC").replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
  );

// ---------- What differs between two texts ----------

/** old[from, to) became new[newFrom, newTo) */
export interface Hunk {
  from: number;
  to: number;
  newFrom: number;
  newTo: number;
}
const DIFF_MAX = 2000;
const DIFF_STEPS = 5_000_000;

/** Myers' diff of two lists, as [from, to, newFrom, newTo]; null when they
 *  differ in more than DIFF_MAX places, or it takes too long. */
function diff(a: string[], b: string[], left: { steps: number }): [number, number, number, number][] | null {
  // row[k]: how far in a the best path of d changes gets on diagonal k = x - y
  const top = Math.min(DIFF_MAX, a.length + b.length);
  const mid = top + 1;
  const row = new Int32Array(2 * mid + 1);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= top && found < 0; d++) {
    trace.push(row.slice(mid - d - 1, mid + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && row[mid + k - 1] < row[mid + k + 1]) ? row[mid + k + 1] : row[mid + k - 1] + 1;
      while (x < a.length && x - k < b.length && a[x] === b[x - k]) x++, left.steps--;
      row[mid + k] = x;
      if (x >= a.length && x - k >= b.length) {
        found = d;
        break;
      }
    }
    if ((left.steps -= d) < 0) return null;
  }
  if (found < 0) return null;
  // Back along the path: what changed, last first
  const changed: [number, number, number, number][] = [];
  for (let d = found, x = a.length, y = b.length; d > 0; d--) {
    const r = trace[d];
    const at = (k: number) => r[k + d + 1];
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const px = down ? at(k + 1) : at(k - 1);
    const py = px - (down ? k + 1 : k - 1);
    const [x1, y1] = down ? [px, py + 1] : [px + 1, py];
    const last = changed.at(-1);
    if (last && last[0] === x1 && last[2] === y1) (last[0] = px), (last[2] = py);
    else changed.push([px, x1, py, y1]);
    x = px;
    y = py;
  }
  return changed.reverse();
}

/** The places where the new text differs from the old one, in order: by
 *  words, then by letters in what changed; null when there are too many. */
export function hunksOf(old: string, now: string): Hunk[] | null {
  const left = { steps: DIFF_STEPS };
  /** The same at the start and the end taken off, then split up */
  const split = (h: Hunk, unit: RegExp): Hunk[] | null => {
    let { from, to, newFrom, newTo } = h;
    while (from < to && newFrom < newTo && old.charCodeAt(from) === now.charCodeAt(newFrom)) from++, newFrom++;
    while (from < to && newFrom < newTo && old.charCodeAt(to - 1) === now.charCodeAt(newTo - 1)) to--, newTo--;
    if (from === to && newFrom === newTo) return [];
    if (from === to || newFrom === newTo) return [{ from, to, newFrom, newTo }];
    const a = old.slice(from, to).match(unit) ?? [];
    const b = now.slice(newFrom, newTo).match(unit) ?? [];
    const starts = (units: string[], first: number) => {
      const out = new Int32Array(units.length + 1);
      out[0] = first;
      units.forEach((u, i) => (out[i + 1] = out[i] + u.length));
      return out;
    };
    const ia = starts(a, from);
    const ib = starts(b, newFrom);
    return diff(a, b, left)?.map(([f, t, nf, nt]) => ({ from: ia[f], to: ia[t], newFrom: ib[nf], newTo: ib[nt] })) ?? null;
  };
  const words = split({ from: 0, to: old.length, newFrom: 0, newTo: now.length }, /[\p{L}\p{N}\p{M}_]+|[^]/gu);
  return words && words.flatMap((h) => split(h, /[^]/gu) ?? [h]);
}
