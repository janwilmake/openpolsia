// Markdown for the repo pages (README files and .md file pages), rendered on
// the server. The text is untrusted (anyone who can write to the company's
// documents, the AI included, writes it), so:
//   - raw HTML is never passed through: it is shown as text (HTML comments
//     are dropped);
//   - every piece of text and every attribute goes through escapeHtml;
//   - links are http(s) or paths inside the repo (resolved here, each
//     segment percent-encoded); anything else (javascript:, data:, mailto:,
//     "//host", paths above the repo) becomes plain text;
//   - images only come from this repo's raw endpoint on the raw host
//     (raster images, and SVGs with ?as=image: the raw host serves only
//     those as image/svg+xml, under a sandbox CSP, and an <img> runs no
//     script and loads nothing; an outside image becomes a link), which the
//     page's CSP (img-src: the site and the raw host) enforces too;
//   - a ```mermaid block is code like any other, marked (MERMAID_MARK) for
//     the page to draw in the browser (public/repo-mermaid.js.txt); at most
//     MERMAID_MAX_DIAGRAMS per file, MERMAID_MAX_CHARS each and
//     MERMAID_MAX_TOTAL together, the rest stays code;
//   - heading ids are prefixed ("md-"), so a README can't clobber the ids
//     the page script uses.
// It also runs on every page view of a public repo, so its cost is bounded
// whatever the input: at most MD_RENDER_MAX characters are rendered (callers
// show longer files as code), block markers are parsed by hand (no
// backtracking regexes on whole lines), searches for closing delimiters are
// remembered or limited to a window, all scanning shares one budget per
// render, tables are capped (columns, rows) and so is the output.
// Supported: ATX and setext headings, paragraphs, emphasis, strikethrough,
// code spans, fenced and indented code, lists (nested, task items),
// blockquotes, tables, horizontal rules, links, images, autolinks.
import { escapeHtml } from "../../../platform/types";


const RASTER = /\.(png|jpe?g|gif|webp|avif|bmp|ico)$/i;
export const isRasterImage = (path: string) => RASTER.test(path);
export const isSvg = (path: string) => /\.svg$/i.test(path);
/** An SVG shown as a picture: only in an <img>, from the raw host, with
 *  this query (repos-host.ts rawFileResponse serves it as image/svg+xml
 *  then, and as text/plain otherwise); at most SVG_IMAGE_MAX bytes */
export const SVG_IMAGE_PARAM = "as=image";
export const SVG_IMAGE_MAX = 2 * 1024 * 1024;
/** A raw address (query "" or "?t=...") with SVG_IMAGE_PARAM added */
export const svgImageQuery = (query: string) => (query ? `${query}&${SVG_IMAGE_PARAM}` : `?${SVG_IMAGE_PARAM}`);

/** A ```mermaid block the page draws starts with this (the renderer escapes
 *  every "<" of the file, so only it can write this) */
export const MERMAID_MARK = '<pre data-lang="mermaid" data-mermaid>';
/** Diagrams drawn per file; the rest stay code */
export const MERMAID_MAX_DIAGRAMS = 20;
/** A diagram's source longer than this (characters) stays code */
export const MERMAID_MAX_CHARS = 50_000;
/** Characters of all a file's diagrams together; past it they stay code */
export const MERMAID_MAX_TOTAL = 100_000;
/** Whether rendered Markdown (or a page with it) has a diagram to draw */
export const hasMermaid = (html: string) => html.includes(MERMAID_MARK);

/** Files a file page shows from the raw host as they are: a PDF in a frame,
 *  audio and video in the browser's player (repos-host.ts rawFileResponse
 *  serves them inline with this type) */
export const INLINE_TYPES: Record<string, { type: string; kind: "pdf" | "audio" | "video" }> = {
  pdf: { type: "application/pdf", kind: "pdf" },
  mp3: { type: "audio/mpeg", kind: "audio" },
  wav: { type: "audio/wav", kind: "audio" },
  ogg: { type: "audio/ogg", kind: "audio" },
  m4a: { type: "audio/mp4", kind: "audio" },
  mp4: { type: "video/mp4", kind: "video" },
  webm: { type: "video/webm", kind: "video" },
  mov: { type: "video/quicktime", kind: "video" }
};
export const inlineFile = (path: string) => {
  const ext = (path.match(/\.([A-Za-z0-9]+)$/)?.[1] || "").toLowerCase();
  return Object.prototype.hasOwnProperty.call(INLINE_TYPES, ext) ? INLINE_TYPES[ext] : null;
};

/** Path segments → a URL path, each segment percent-encoded. */
export const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

/** Markdown longer than this (characters) is shown as code, not rendered. */
export const MD_RENDER_MAX = 100 * 1024;
/** Rendered HTML stops (with a note) after this many characters. */
export const MD_OUTPUT_MAX = 2 * 1024 * 1024;
export const MD_TABLE_COLS = 64;
export const MD_TABLE_ROWS = 1000;
/** Characters all window scans of one render may look at together. */
const SCAN_BUDGET = 4_000_000;

/** Where links and images of a Markdown file in a repo go. */
export interface MdLinks {
  repo: string;
  /** The folder the Markdown file is in ("" for the top folder) */
  dir: string;
  /** The company's repo pages (/repo/<slug>); "" by default */
  base?: string;
  /** The raw host's origin for images; "" by default */
  raw?: string;
  /** Added to each image's address (a private repo's raw token) */
  rawQuery?: string;
}

/** A relative link resolved against `dir`: the repo path and the #hash, or
 *  null when it leaves the repo or can't be decoded. */
function resolveInRepo(href: string, dir: string): { path: string; hash: string } | null {
  let h = href;
  let hash = "";
  const hi = h.indexOf("#");
  if (hi >= 0) {
    hash = h.slice(hi + 1);
    h = h.slice(0, hi);
  }
  const qi = h.indexOf("?");
  if (qi >= 0) h = h.slice(0, qi);
  const parts = h.startsWith("/") ? [] : dir ? dir.split("/") : [];
  for (const raw of h.split("/")) {
    let seg: string;
    try {
      seg = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (seg.includes("/") || seg.includes("\\") || /[\0-\x1f\x7f]/.test(seg)) return null;
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (!parts.length) return null;
      parts.pop();
      continue;
    }
    if (seg.toLowerCase() === ".git") return null;
    parts.push(seg);
  }
  return { path: parts.join("/"), hash };
}

const anchor = (hash: string) => "#md-" + slug(hash);

/** A link's href on this page, or null (then the text is shown without a link). */
export function mdHref(href: string, links: MdLinks): string | null {
  // What a URL parser ignores: tabs and newlines anywhere, controls and spaces around
  const h = href.replace(/[\t\n\r]/g, "").replace(/^[\0-\x20]+/, "").trimEnd();
  if (!h) return null;
  if (h.startsWith("#")) return anchor(h.slice(1));
  if (h.startsWith("//") || h.startsWith("\\")) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(h)) {
    try {
      const u = new URL(h);
      return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
    } catch {
      return null;
    }
  }
  const r = resolveInRepo(h, links.dir);
  if (!r) return null;
  const base = (links.base || "") + "/" + encodeURIComponent(links.repo);
  // A folder answers /blob/ with a redirect to /tree/
  return (r.path ? `${base}/blob/${encodePath(r.path)}` : base) + (r.hash ? anchor(r.hash) : "");
}

/** An image's src: a raster image or an SVG of this repo, through its raw
 *  endpoint (an SVG as an image: SVG_IMAGE_PARAM); else null. */
export function mdImageSrc(src: string, links: MdLinks): string | null {
  const s = src.replace(/[\t\n\r]/g, "").trim();
  if (!s || /^[a-z][a-z0-9+.-]*:/i.test(s) || s.startsWith("//") || s.startsWith("\\") || s.startsWith("#")) return null;
  const r = resolveInRepo(s, links.dir);
  if (!r || !r.path || !(isRasterImage(r.path) || isSvg(r.path))) return null;
  const q = links.rawQuery || "";
  return `${links.raw || ""}/${encodeURIComponent(links.repo)}/raw/${encodePath(r.path)}${isSvg(r.path) ? svgImageQuery(q) : q}`;
}

function slug(text: string): string {
  return (
    String(text)
      .slice(0, 200)
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .trim()
      .replace(/\s+/g, "-")
      .slice(0, 80) || "section"
  );
}

// ---------- Inline ----------

/** One render's shared state. */
interface St {
  links: MdLinks;
  /** Characters window scans may still look at (linkAt, emphasis) */
  scan: number;
}

const BACKTICKS = /`+/y;
const AUTOLINK = /<(https?:\/\/[^\s<>]+)>/iy;
const BARE_URL = /https?:\/\/[^\s<>"'`]+/iy;
/** A sticky regex matched at position i (no slicing: paragraphs can be long). */
function matchAt(re: RegExp, s: string, i: number): RegExpExecArray | null {
  re.lastIndex = i;
  return re.exec(s);
}
/** How far a closing emphasis delimiter is looked for */
const EMPH_SCAN = 4000;
/** How far a link label or destination is looked for */
const LINK_SCAN = 1000;
/** A run of characters no inline rule starts with */
const PLAIN = /[^\\`!\[<*_~\nhH]+/y;
const PUNCT = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;
const isSpace = (c: string | undefined) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || c === "\v";

/** s.indexOf(needle, from), remembered per needle: positions only move
 *  forward within one paragraph, so a search is never repeated (and "not
 *  found" stays not found for every later position). */
function finder(s: string) {
  const memo = new Map<string, { from: number; at: number }>();
  return (needle: string, from: number): number => {
    const m = memo.get(needle);
    if (m && from >= m.from && (m.at === -1 || m.at >= from)) return m.at;
    const at = s.indexOf(needle, from);
    memo.set(needle, { from, at });
    return at;
  };
}

/** [label](dest "title"): the end of the label and the destination, or null. */
function linkAt(s: string, i: number, st: St): { label: string; dest: string; end: number } | null {
  // s[i] === "["
  if (st.scan <= 0) return null;
  let depth = 0;
  let j = i;
  const stop = Math.min(s.length, i + LINK_SCAN);
  for (; j < stop; j++) {
    const c = s[j];
    if (c === "\\") {
      j++;
      continue;
    }
    if (c === "`") {
      // A code span inside the label: skip it (looked for within the window only)
      const run = matchAt(BACKTICKS, s, j)![0];
      const close = s.slice(j + run.length, stop).indexOf(run);
      j += close >= 0 ? run.length + close + run.length - 1 : run.length - 1;
      continue;
    }
    if (c === "[") depth++;
    else if (c === "]" && --depth === 0) break;
  }
  st.scan -= j - i;
  if (j >= stop || s[j + 1] !== "(") return null;
  const label = s.slice(i + 1, j);
  let k = j + 2;
  while (s[k] === " ") k++;
  // Destination and title: looked for within a window too
  const end = Math.min(s.length, k + LINK_SCAN);
  const find = (ch: string, from: number) => {
    const x = s.slice(from, end).indexOf(ch);
    st.scan -= x < 0 ? end - from : x;
    return x < 0 ? -1 : from + x;
  };
  let dest = "";
  if (s[k] === "<") {
    const close = find(">", k);
    if (close < 0) return null;
    dest = s.slice(k + 1, close);
    k = close + 1;
  } else {
    let par = 0;
    const st0 = k;
    for (; k < end; k++) {
      const c = s[k];
      if (c === "\\") {
        k++;
        continue;
      }
      if (isSpace(c)) break;
      if (c === "(") par++;
      else if (c === ")") {
        if (par === 0) break;
        par--;
      }
    }
    st.scan -= k - st0;
    dest = s.slice(st0, k);
  }
  while (s[k] === " ") k++;
  // An optional title: "...", '...' or (...)
  const open = s[k];
  if (open === '"' || open === "'" || open === "(") {
    const close = find(open === "(" ? ")" : open, k + 1);
    if (close < 0) return null;
    k = close + 1;
    while (s[k] === " ") k++;
  }
  if (s[k] !== ")") return null;
  return { label, dest: dest.replace(/\\([^\w\s])/g, "$1"), end: k + 1 };
}

/** Text without markup, for alt text and heading ids (short inputs only). */
function plain(s: string): string {
  return s
    .slice(0, 200)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*_~]/g, "")
    .replace(/\\([^\w\s])/g, "$1");
}

/** The end of a bare URL that starts at `start` and runs to `end`: trailing
 *  punctuation and unbalanced ")" left out (one backwards scan). */
function urlEnd(s: string, start: number, end: number): number {
  let open = 0;
  let close = 0;
  for (let k = start; k < end; k++) {
    if (s[k] === "(") open++;
    else if (s[k] === ")") close++;
  }
  let e = end;
  while (e > start) {
    const c = s[e - 1];
    if (".,;:!?*_~".includes(c)) e--;
    else if (c === ")" && close > open) {
      close--;
      e--;
    } else break;
  }
  return e;
}

const linkTag = (href: string, inner: string) => `<a href="${escapeHtml(href)}" rel="nofollow noopener noreferrer">${inner}</a>`;

function inline(s: string, st: St, inLink = false, depth = 0): string {
  const o: string[] = [];
  const find = finder(s);
  const links = st.links;
  let i = 0;
  const n = s.length;
  while (i < n) {
    const c = s[i];
    // Backslash escapes and hard breaks
    if (c === "\\") {
      if (s[i + 1] === "\n") {
        o.push("<br>\n");
        i += 2;
        continue;
      }
      if (i + 1 < n && PUNCT.test(s[i + 1])) {
        o.push(escapeHtml(s[i + 1]));
        i += 2;
        continue;
      }
    }
    if (c === "\n") {
      o.push("\n");
      i++;
      continue;
    }
    // Code spans: the next run of exactly as many backticks
    if (c === "`") {
      const run = matchAt(BACKTICKS, s, i)![0];
      let close = find(run, i + run.length);
      // A longer run isn't a match: look on past it (each step moves forward)
      while (close >= 0 && (s[close + run.length] === "`" || s[close - 1] === "`")) {
        let e = close;
        while (s[e] === "`") e++;
        close = find(run, e);
      }
      if (close >= 0) {
        let code = s.slice(i + run.length, close).replace(/\n/g, " ");
        if (code.length > 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim()) code = code.slice(1, -1);
        o.push(`<code>${escapeHtml(code)}</code>`);
        i = close + run.length;
        continue;
      }
      o.push(escapeHtml(run));
      i += run.length;
      continue;
    }
    // Images
    if (c === "!" && s[i + 1] === "[") {
      const l = linkAt(s, i + 1, st);
      if (l) {
        const alt = plain(l.label);
        const src = mdImageSrc(l.dest, links);
        if (src) {
          // Opens full size on its file page (a link of this repo, as any
          // other); inside a link the image is that link's
          const img = `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" loading="lazy">`;
          const page = inLink ? null : mdHref(l.dest, links);
          o.push(page ? `<a href="${escapeHtml(page)}" class="md-img">${img}</a>` : img);
        } else {
          // An outside image (blocked by the CSP anyway): a link to it
          const href = inLink ? null : mdHref(l.dest, links);
          const text = escapeHtml(alt || l.dest);
          o.push(href ? linkTag(href, text) : text);
        }
        i = l.end;
        continue;
      }
    }
    // Links
    if (c === "[") {
      const l = linkAt(s, i, st);
      if (l) {
        const label = inline(l.label, st, true, depth + 1);
        const href = inLink ? null : mdHref(l.dest, links);
        o.push(href ? linkTag(href, label) : label);
        i = l.end;
        continue;
      }
    }
    if (c === "<") {
      // Autolinks <https://...>
      const m = matchAt(AUTOLINK, s, i);
      if (m) {
        const href = inLink ? null : mdHref(m[1], links);
        o.push(href ? linkTag(href, escapeHtml(m[1])) : escapeHtml(m[1]));
        i += m[0].length;
        continue;
      }
      // <!-- comments --> are dropped; other HTML is shown as text
      if (s.startsWith("<!--", i)) {
        const close = find("-->", i + 4);
        if (close >= 0) {
          i = close + 3;
          continue;
        }
      }
    }
    // Bare URLs
    if ((c === "h" || c === "H") && (i === 0 || isSpace(s[i - 1]) || "(*_~".includes(s[i - 1]))) {
      const m = matchAt(BARE_URL, s, i);
      if (m) {
        const e = urlEnd(s, i, i + m[0].length);
        const u = s.slice(i, e);
        const href = inLink ? null : mdHref(u, links);
        o.push(href ? linkTag(href, escapeHtml(u)) : escapeHtml(u));
        i = e;
        continue;
      }
    }
    // Emphasis: **strong**, __strong__, *em*, _em_, ~~del~~
    if ((c === "*" || c === "_" || c === "~") && depth < 12 && st.scan > 0) {
      const leftOk = c !== "_" || i === 0 || !/[\p{L}\p{N}]/u.test(s[i - 1]);
      const tryDelim = (d: string, tag: string) => {
        if (!s.startsWith(d, i) || !leftOk) return false;
        const after = s[i + d.length];
        if (!after || isSpace(after)) return false;
        let k = i + d.length;
        for (let tries = 0; ; tries++) {
          k = find(d, k + 1);
          if (k < 0 || tries > 50 || k - i > EMPH_SCAN) {
            st.scan -= 64;
            return false;
          }
          if (s[k - 1] === "\\" || isSpace(s[k - 1])) continue;
          if (c === "_" && /[\p{L}\p{N}]/u.test(s[k + d.length] || "")) continue;
          if (d.length === 1 && s[k + 1] === c) {
            k++;
            continue;
          }
          break;
        }
        st.scan -= k - i;
        o.push(`<${tag}>${inline(s.slice(i + d.length, k), st, inLink, depth + 1)}</${tag}>`);
        i = k + d.length;
        return true;
      };
      if (c === "~" ? tryDelim("~~", "del") : tryDelim(c + c, "strong") || tryDelim(c, "em")) continue;
    }
    const run = matchAt(PLAIN, s, i);
    if (run) {
      const t = run[0];
      i += t.length;
      // Two or more spaces before a newline: a hard break
      if (s[i] === "\n" && t.endsWith("  ")) o.push(escapeHtml(t.trimEnd()), "<br>");
      else o.push(escapeHtml(t));
      continue;
    }
    o.push(escapeHtml(c));
    i++;
  }
  return o.join("");
}

// ---------- Blocks (markers parsed by hand) ----------

const blank = (l: string) => !l.trim();
const indentOf = (l: string) => {
  let i = 0;
  while (l.charCodeAt(i) === 32) i++;
  return i;
};

function atxHeading(l: string): { lvl: number; text: string } | null {
  const ind = indentOf(l);
  if (ind > 3) return null;
  let j = ind;
  while (l[j] === "#") j++;
  const lvl = j - ind;
  if (lvl < 1 || lvl > 6 || (j < l.length && l[j] !== " " && l[j] !== "\t")) return null;
  let text = l.slice(j).trim();
  // An optional closing run of #, after a space
  let e = text.length;
  while (e > 0 && text[e - 1] === "#") e--;
  if (e === 0) text = "";
  else if (e < text.length && (text[e - 1] === " " || text[e - 1] === "\t")) text = text.slice(0, e).trimEnd();
  return { lvl, text };
}

function isHr(l: string): boolean {
  const ind = indentOf(l);
  const c = l[ind];
  if (ind > 3 || (c !== "-" && c !== "*" && c !== "_")) return false;
  let n = 0;
  for (let k = ind; k < l.length; k++) {
    if (l[k] === c) n++;
    else if (l[k] !== " " && l[k] !== "\t") return false;
  }
  return n >= 3;
}

/** A setext underline: only "=" (level 1) or only "-" (level 2), then spaces. */
function setextLevel(l: string): number {
  const ind = indentOf(l);
  const c = l[ind];
  if (ind > 3 || (c !== "=" && c !== "-")) return 0;
  let k = ind;
  while (l[k] === c) k++;
  return l.slice(k).trim() ? 0 : c === "=" ? 1 : 2;
}

interface Fence {
  ch: string;
  len: number;
  info: string;
  ind: number;
}
function fenceOpen(l: string): Fence | null {
  const ind = indentOf(l);
  const ch = l[ind];
  if (ind > 3 || (ch !== "`" && ch !== "~")) return null;
  let j = ind;
  while (l[j] === ch) j++;
  if (j - ind < 3) return null;
  const info = l.slice(j);
  if (ch === "`" && info.includes("`")) return null;
  return { ch, len: j - ind, info, ind };
}
function fenceCloses(l: string, f: Fence): boolean {
  const ind = indentOf(l);
  if (ind > 3) return false;
  let j = ind;
  while (l[j] === f.ch) j++;
  return j - ind >= f.len && !l.slice(j).trim();
}

const isQuote = (l: string) => {
  const ind = indentOf(l);
  return ind <= 3 && l[ind] === ">";
};
const unquote = (l: string) => {
  const ind = indentOf(l);
  return l.slice(ind + (l[ind + 1] === " " ? 2 : 1));
};

/** A list item: indent, marker ("-", "*", "+", "1." or "1)"), padding, content. */
function listItem(l: string): { ind: number; marker: string; pad: number; rest: string } | null {
  const ind = indentOf(l);
  if (ind > 3) return null;
  let j = ind;
  const c = l[j];
  if (c === "-" || c === "*" || c === "+") j++;
  else {
    while (j - ind < 9 && l.charCodeAt(j) >= 48 && l.charCodeAt(j) <= 57) j++;
    if (j === ind || (l[j] !== "." && l[j] !== ")")) return null;
    j++;
  }
  const marker = l.slice(ind, j);
  let k = j;
  while (l[k] === " " || l[k] === "\t") k++;
  if (k === j && k < l.length) return null;
  return { ind, marker, pad: k - j, rest: l.slice(k) };
}

function isTableSep(l: string | undefined): boolean {
  if (l === undefined || !l.includes("-") || indentOf(l) > 3) return false;
  let t = l.trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|")) t = t.slice(0, -1);
  if (!t) return false;
  for (const cell of t.split("|")) if (!/^:?-+:?$/.test(cell.trim())) return false;
  return true;
}

function splitRow(line: string, max: number): string[] {
  let t = line.trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|") && !t.endsWith("\\|")) t = t.slice(0, -1);
  const cells: string[] = [];
  let from = 0;
  let cur = "";
  let code = false;
  for (let i = 0; i < t.length && cells.length < max; i++) {
    const ch = t[i];
    if (ch === "\\" && t[i + 1] === "|") {
      cur += t.slice(from, i) + "|";
      from = i + 2;
      i++;
      continue;
    }
    if (ch === "`") code = !code;
    if (ch === "|" && !code) {
      cells.push((cur + t.slice(from, i)).trim());
      cur = "";
      from = i + 1;
    }
  }
  if (cells.length < max) cells.push((cur + t.slice(from)).trim());
  return cells;
}

interface Ctx {
  st: St;
  ids: Map<string, number>;
  depth: number;
  /** Characters of HTML made so far; rendering stops at MD_OUTPUT_MAX */
  size: number;
  cut: boolean;
  /** ```mermaid blocks marked to draw so far, and their characters */
  diagrams: number;
  diagramChars: number;
}

function headingId(text: string, ctx: Ctx): string {
  const base = slug(plain(text));
  const n = ctx.ids.get(base) || 0;
  ctx.ids.set(base, n + 1);
  return "md-" + (n ? `${base}-${n}` : base);
}

function startsBlock(l: string, next: string | undefined): boolean {
  return !!fenceOpen(l) || !!atxHeading(l) || isHr(l) || isQuote(l) || !!listItem(l) || (l.includes("|") && isTableSep(next));
}

function blocks(lines: string[], ctx: Ctx, tight = false): string {
  if (ctx.depth > 20) return `<p>${escapeHtml(lines.join("\n"))}</p>`;
  ctx.depth++;
  let out = "";
  const add = (h: string) => {
    out += h;
    ctx.size += h.length;
    if (ctx.size > MD_OUTPUT_MAX) ctx.cut = true;
  };
  let i = 0;
  while (i < lines.length && !ctx.cut) {
    const l = lines[i];
    if (blank(l)) {
      i++;
      continue;
    }
    // Fenced code
    const fence = fenceOpen(l);
    if (fence) {
      const code: string[] = [];
      i++;
      while (i < lines.length) {
        if (fenceCloses(lines[i], fence)) {
          i++;
          break;
        }
        const line = lines[i++];
        code.push(line.slice(Math.min(fence.ind, indentOf(line))));
      }
      const lang = fence.info.trim().split(/\s+/)[0].replace(/[^\w+#.-]/g, "").slice(0, 40);
      const source = code.join("\n");
      // A diagram the page draws (MERMAID_MARK): its source as code, as always
      const draw = lang.toLowerCase() === "mermaid" && source.trim() !== "" && source.length <= MERMAID_MAX_CHARS && ctx.diagrams < MERMAID_MAX_DIAGRAMS && ctx.diagramChars + source.length <= MERMAID_MAX_TOTAL;
      if (draw) {
        ctx.diagrams++;
        ctx.diagramChars += source.length;
      }
      const open = draw ? MERMAID_MARK : `<pre${lang ? ` data-lang="${escapeHtml(lang)}"` : ""}>`;
      add(`${open}<code>${escapeHtml(source)}</code></pre>\n`);
      continue;
    }
    // Indented code
    if (l.startsWith("    ") || l.startsWith("\t")) {
      const code: string[] = [];
      while (i < lines.length && (lines[i].startsWith("    ") || lines[i].startsWith("\t") || blank(lines[i]))) {
        const line = lines[i++];
        code.push(line.startsWith("\t") ? line.slice(1) : line.slice(4));
      }
      while (code.length && blank(code[code.length - 1])) code.pop();
      add(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>\n`);
      continue;
    }
    const h = atxHeading(l);
    if (h) {
      add(`<h${h.lvl} id="${escapeHtml(headingId(h.text, ctx))}">${inline(h.text, ctx.st)}</h${h.lvl}>\n`);
      i++;
      continue;
    }
    if (isHr(l)) {
      add("<hr>\n");
      i++;
      continue;
    }
    // Blockquote: its lines without "> ", and lazy continuation lines
    if (isQuote(l)) {
      const inner: string[] = [];
      while (i < lines.length && !blank(lines[i]) && (isQuote(lines[i]) || !startsBlock(lines[i], lines[i + 1]))) {
        const line = lines[i++];
        inner.push(isQuote(line) ? unquote(line) : line);
      }
      add(`<blockquote>\n${blocks(inner, ctx)}</blockquote>\n`);
      continue;
    }
    // Lists
    const item = listItem(l);
    if (item) {
      const ordered = item.marker.length > 1 || /\d/.test(item.marker);
      const bullet = item.marker.slice(-1);
      const items: string[][] = [];
      let loose = false;
      let cur: string[] = [];
      let contentIndent = 0;
      let sawBlank = false;
      while (i < lines.length) {
        const line = lines[i];
        const m = isHr(line) ? null : listItem(line);
        // A sibling item: same kind of marker, less indented than the current item's content
        if (m && (!cur.length || m.ind < contentIndent) && (m.marker.length > 1 || /\d/.test(m.marker)) === ordered && m.marker.slice(-1) === bullet) {
          if (cur.length) items.push(cur);
          // A blank line between items makes the list loose (paragraphs)
          if (sawBlank && cur.length) loose = true;
          sawBlank = false;
          contentIndent = m.ind + m.marker.length + (m.pad >= 1 && m.pad <= 4 ? m.pad : 1);
          cur = [m.rest];
          i++;
          continue;
        }
        if (blank(line)) {
          sawBlank = true;
          cur.push("");
          i++;
          continue;
        }
        if (indentOf(line) >= contentIndent) {
          // A blank line between blocks of one item makes it loose too
          if (sawBlank) loose = true;
          cur.push(line.slice(contentIndent));
          sawBlank = false;
          i++;
          continue;
        }
        // Lazy continuation of the item's paragraph
        if (!sawBlank && !startsBlock(line, lines[i + 1])) {
          cur.push(line.trim());
          i++;
          continue;
        }
        break;
      }
      if (cur.length) items.push(cur);
      const last = items[items.length - 1];
      while (last && last.length && blank(last[last.length - 1])) last.pop();
      const start = ordered ? parseInt(item.marker, 10) : 1;
      const tag = ordered ? "ol" : "ul";
      add(`<${tag}${ordered && start !== 1 ? ` start="${start}"` : ""}>\n`);
      for (const it of items) {
        if (ctx.cut) break;
        let first = it[0] || "";
        let box = "";
        if ((first.startsWith("[ ]") || first.startsWith("[x]") || first.startsWith("[X]")) && (first[3] === " " || first[3] === "\t")) {
          box = `<input type="checkbox" disabled${first[1] === " " ? "" : " checked"}> `;
          first = first.slice(4).trimStart();
        }
        add(`<li${box ? ' class="task"' : ""}>${box}${blocks([first, ...it.slice(1)], ctx, !loose)}</li>\n`);
      }
      add(`</${tag}>\n`);
      continue;
    }
    // Tables (at most MD_TABLE_COLS columns and MD_TABLE_ROWS rows shown)
    if (l.includes("|") && isTableSep(lines[i + 1])) {
      const head = splitRow(l, MD_TABLE_COLS);
      const align = splitRow(lines[i + 1], MD_TABLE_COLS).map((c) => {
        const left = c.startsWith(":");
        const right = c.endsWith(":");
        return left && right ? "center" : right ? "right" : left ? "left" : "";
      });
      i += 2;
      const cell = (tag: string, c: string, k: number) => `<${tag}${align[k] ? ` align="${align[k]}"` : ""}>${inline(c, ctx.st)}</${tag}>`;
      add(`<table>\n<thead><tr>${head.map((c, k) => cell("th", c, k)).join("")}</tr></thead>\n<tbody>\n`);
      let rows = 0;
      while (i < lines.length && !blank(lines[i]) && lines[i].includes("|") && !startsBlock(lines[i], undefined)) {
        const line = lines[i++];
        if (rows++ >= MD_TABLE_ROWS || ctx.cut) continue;
        const r = splitRow(line, head.length);
        add(`<tr>${head.map((_, k) => cell("td", r[k] || "", k)).join("")}</tr>\n`);
      }
      add("</tbody>\n</table>\n");
      if (rows > MD_TABLE_ROWS) add(`<p><em>${rows - MD_TABLE_ROWS} more rows aren&#39;t shown.</em></p>\n`);
      continue;
    }
    // Paragraph (or a setext heading)
    const para: string[] = [];
    let setext = 0;
    while (i < lines.length && !blank(lines[i])) {
      if (para.length && (setext = setextLevel(lines[i]))) {
        i++;
        break;
      }
      if (para.length && startsBlock(lines[i], lines[i + 1])) break;
      const line = lines[i++];
      para.push(line.slice(Math.min(3, indentOf(line))));
    }
    const text = para.join("\n").trimEnd();
    if (setext) add(`<h${setext} id="${escapeHtml(headingId(text, ctx))}">${inline(text, ctx.st)}</h${setext}>\n`);
    else add(tight ? inline(text, ctx.st) + "\n" : `<p>${inline(text, ctx.st)}</p>\n`);
  }
  ctx.depth--;
  return out;
}

/** UTF-8 text, or null for binary content (a NUL byte, or not valid UTF-8). */
export function decodeText(bytes: Uint8Array): string | null {
  if (bytes.subarray(0, 8000).includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Whether a file looks like text, from its first bytes (no NUL, valid
 *  UTF-8 so far): for files that are streamed rather than read whole. */
export function looksText(head: Uint8Array): boolean {
  if (head.subarray(0, 8000).includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(head, { stream: true });
    return true;
  } catch {
    return false;
  }
}

/** Drop <!-- comments --> (one pass; an unclosed one ends the search). */
function dropComments(s: string): string {
  let out = "";
  let from = 0;
  for (;;) {
    const a = s.indexOf("<!--", from);
    if (a < 0) break;
    const b = s.indexOf("-->", a + 4);
    if (b < 0) break;
    out += s.slice(from, a);
    from = b + 3;
  }
  return out + s.slice(from);
}

/** Safe HTML for a Markdown file of a repo (see the top of this file).
 *  Callers show files longer than MD_RENDER_MAX as code; here they are cut. */
export function renderRepoMarkdown(src: string, links: MdLinks): string {
  const full = String(src || "");
  const text = dropComments(full.slice(0, MD_RENDER_MAX).replace(/\r\n?/g, "\n").replace(/\0/g, "�"));
  const ctx: Ctx = { st: { links, scan: SCAN_BUDGET }, ids: new Map(), depth: 0, size: 0, cut: false, diagrams: 0, diagramChars: 0 };
  let html = blocks(text.split("\n"), ctx);
  if (ctx.cut || full.length > MD_RENDER_MAX) html += `<p><em>The rest of this file isn&#39;t shown here.</em></p>\n`;
  return html;
}

/** Rendered Markdown by blob (content-addressed, so never stale), most
 *  recently used last; bounded in entries and characters. */
const RENDERED = new Map<string, string>();
let renderedSize = 0;
const RENDERED_MAX = 4 * 1024 * 1024;

/** renderRepoMarkdown, remembered per blob sha and place (links depend on
 *  the company, the repo, the folder and a private repo's raw token). */
export function renderRepoMarkdownCached(sha: string | undefined, src: string, links: MdLinks): string {
  if (!sha) return renderRepoMarkdown(src, links);
  const key = `${sha}\n${links.repo}\n${links.dir}\n${links.base || ""}\n${links.raw || ""}\n${links.rawQuery || ""}`;
  const hit = RENDERED.get(key);
  if (hit !== undefined) {
    RENDERED.delete(key);
    RENDERED.set(key, hit);
    return hit;
  }
  const html = renderRepoMarkdown(src, links);
  if (html.length <= RENDERED_MAX / 4) {
    RENDERED.set(key, html);
    renderedSize += html.length;
    for (const [k, v] of RENDERED) {
      if (renderedSize <= RENDERED_MAX && RENDERED.size <= 200) break;
      RENDERED.delete(k);
      renderedSize -= v.length;
    }
  }
  return html;
}
