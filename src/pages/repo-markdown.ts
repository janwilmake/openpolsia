// Markdown for the repos host (README files and .md file pages), rendered on
// the server. The text is untrusted (anyone who can write to the company's
// documents, the AI included, writes it), so:
//   - raw HTML is never passed through: it is shown as text (HTML comments
//     are dropped);
//   - every piece of text and every attribute goes through escHtml;
//   - links are http(s) or paths inside the repo (resolved here, each
//     segment percent-encoded); anything else (javascript:, data:, mailto:,
//     "//host", paths above the repo) becomes plain text;
//   - images only come from this repo's raw endpoint (raster images; an SVG
//     or an outside image becomes a link), which the page's CSP
//     (img-src 'self') enforces too;
//   - heading ids are prefixed ("md-"), so a README can't clobber the ids
//     the page script uses.
// Supported: ATX and setext headings, paragraphs, emphasis, strikethrough,
// code spans, fenced and indented code, lists (nested, task items),
// blockquotes, tables, horizontal rules, links, images, autolinks.

export function escHtml(v: unknown): string {
  return String(v == null ? "" : v)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const RASTER = /\.(png|jpe?g|gif|webp|avif|bmp|ico)$/i;
export const isRasterImage = (path: string) => RASTER.test(path);

/** Path segments → a URL path, each segment percent-encoded. */
export const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

/** Where links and images of a Markdown file in a repo go. */
export interface MdLinks {
  repo: string;
  /** The folder the Markdown file is in ("" for the top folder) */
  dir: string;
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
    if (seg.includes("/") || seg.includes("\\") || /[\0-\x1f]/.test(seg)) return null;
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
  const h = href.replace(/[\t\n\r]/g, "").replace(/^[\0-\x20]+|[\0-\x20]+$/g, "");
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
  const base = "/" + encodeURIComponent(links.repo);
  // A folder answers /blob/ with a redirect to /tree/
  return (r.path ? `${base}/blob/${encodePath(r.path)}` : base) + (r.hash ? anchor(r.hash) : "");
}

/** An image's src: a raster image of this repo, through its raw endpoint; else null. */
export function mdImageSrc(src: string, links: MdLinks): string | null {
  const s = src.replace(/[\t\n\r]/g, "").trim();
  if (!s || /^[a-z][a-z0-9+.-]*:/i.test(s) || s.startsWith("//") || s.startsWith("\\") || s.startsWith("#")) return null;
  const r = resolveInRepo(s, links.dir);
  if (!r || !r.path || !isRasterImage(r.path)) return null;
  return `/${encodeURIComponent(links.repo)}/raw/${encodePath(r.path)}`;
}

function slug(text: string): string {
  return (
    String(text)
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .trim()
      .replace(/\s+/g, "-")
      .slice(0, 80) || "section"
  );
}

// ---------- Inline ----------

const BACKTICKS = /`+/y;
const AUTOLINK = /<(https?:\/\/[^\s<>]+)>/iy;
const BARE_URL = /https?:\/\/[^\s<>"'`]+/iy;
/** A sticky regex matched at position i (no slicing: paragraphs can be long). */
function matchAt(re: RegExp, s: string, i: number): RegExpExecArray | null {
  re.lastIndex = i;
  return re.exec(s);
}
const MAX_SCAN = 4000;
/** How far a link label or destination is looked for */
const LINK_SCAN = 1000;
/** A run of characters no inline rule starts with */
const PLAIN = /[^\\`!\[<*_~\nhH]+/y;

const PUNCT = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;

/** [label](dest "title"): the end of the label and the destination, or null. */
function linkAt(s: string, i: number): { label: string; dest: string; end: number } | null {
  // s[i] === "["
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
  if (j >= stop || s[j + 1] !== "(") return null;
  const label = s.slice(i + 1, j);
  let k = j + 2;
  while (s[k] === " ") k++;
  // Destination and title: looked for within a window too
  const end = Math.min(s.length, k + LINK_SCAN);
  const find = (ch: string, from: number) => {
    const x = s.slice(from, end).indexOf(ch);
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
    const st = k;
    for (; k < end; k++) {
      const c = s[k];
      if (c === "\\") {
        k++;
        continue;
      }
      if (/\s/.test(c)) break;
      if (c === "(") par++;
      else if (c === ")") {
        if (par === 0) break;
        par--;
      }
    }
    dest = s.slice(st, k);
  }
  while (s[k] === " ") k++;
  // An optional title: "...", '...' or (...)
  const open = s[k];
  if (open === '"' || open === "'" || open === "(") {
    const closeCh = open === "(" ? ")" : open;
    const close = find(closeCh, k + 1);
    if (close < 0) return null;
    k = close + 1;
    while (s[k] === " ") k++;
  }
  if (s[k] !== ")") return null;
  return { label, dest: dest.replace(/\\([^\w\s])/g, "$1"), end: k + 1 };
}

/** Text without markup, for alt text and heading ids. */
function plain(s: string): string {
  return s
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*_~]/g, "")
    .replace(/\\([^\w\s])/g, "$1");
}

function inline(s: string, links: MdLinks, inLink = false, depth = 0): string {
  const o: string[] = [];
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
        o.push(escHtml(s[i + 1]));
        i += 2;
        continue;
      }
    }
    if (c === "\n") {
      o.push("\n");
      i++;
      continue;
    }
    // Code spans
    if (c === "`") {
      const run = matchAt(BACKTICKS, s, i)![0];
      const close = s.indexOf(run, i + run.length);
      if (close > 0 && s[close + run.length] !== "`") {
        let code = s.slice(i + run.length, close).replace(/\n/g, " ");
        if (/^ .* $/.test(code) && code.trim()) code = code.slice(1, -1);
        o.push(`<code>${escHtml(code)}</code>`);
        i = close + run.length;
        continue;
      }
      o.push(escHtml(run));
      i += run.length;
      continue;
    }
    // Images
    if (c === "!" && s[i + 1] === "[") {
      const l = linkAt(s, i + 1);
      if (l) {
        const alt = plain(l.label);
        const src = mdImageSrc(l.dest, links);
        if (src) o.push(`<img src="${escHtml(src)}" alt="${escHtml(alt)}" loading="lazy">`);
        else {
          // An outside image (blocked by the CSP anyway) or an SVG: a link to it
          const href = inLink ? null : mdHref(l.dest, links);
          const text = escHtml(alt || l.dest);
          o.push(href ? `<a href="${escHtml(href)}" rel="nofollow noopener noreferrer">${text}</a>` : text);
        }
        i = l.end;
        continue;
      }
    }
    // Links
    if (c === "[") {
      const l = linkAt(s, i);
      if (l) {
        const label = inline(l.label, links, true, depth + 1);
        const href = inLink ? null : mdHref(l.dest, links);
        o.push(href ? `<a href="${escHtml(href)}" rel="nofollow noopener noreferrer">${label}</a>` : label);
        i = l.end;
        continue;
      }
    }
    // Autolinks <https://...>
    if (c === "<") {
      const m = matchAt(AUTOLINK, s, i);
      if (m) {
        const href = inLink ? null : mdHref(m[1], links);
        o.push(href ? `<a href="${escHtml(href)}" rel="nofollow noopener noreferrer">${escHtml(m[1])}</a>` : escHtml(m[1]));
        i += m[0].length;
        continue;
      }
      // <!-- comments --> are dropped; other HTML is shown as text
      if (s.startsWith("<!--", i)) {
        const close = s.indexOf("-->", i + 4);
        if (close >= 0) {
          i = close + 3;
          continue;
        }
      }
    }
    // Bare URLs
    if ((c === "h" || c === "H") && (i === 0 || /[\s(*_~]/.test(s[i - 1]))) {
      const m = matchAt(BARE_URL, s, i);
      if (m) {
        let u = m[0];
        while (/[.,;:!?*_~]$/.test(u) || (/\)$/.test(u) && (u.match(/\(/g) || []).length < (u.match(/\)/g) || []).length)) u = u.slice(0, -1);
        const href = inLink ? null : mdHref(u, links);
        o.push(href ? `<a href="${escHtml(href)}" rel="nofollow noopener noreferrer">${escHtml(u)}</a>` : escHtml(u));
        i += u.length;
        continue;
      }
    }
    // Emphasis: **strong**, __strong__, *em*, _em_, ~~del~~
    if ((c === "*" || c === "_" || c === "~") && depth < 12) {
      const leftOk = c !== "_" || i === 0 || !/[\p{L}\p{N}]/u.test(s[i - 1]);
      const tryDelim = (d: string, tag: string) => {
        if (!s.startsWith(d, i) || !leftOk) return false;
        const after = s[i + d.length];
        if (!after || /\s/.test(after)) return false;
        let k = i + d.length;
        for (let tries = 0; ; tries++) {
          k = s.indexOf(d, k + 1);
          if (k < 0 || tries > 50 || k - i > MAX_SCAN) return false;
          if (s[k - 1] === "\\" || /\s/.test(s[k - 1])) continue;
          if (c === "_" && /[\p{L}\p{N}]/u.test(s[k + d.length] || "")) continue;
          if (d.length === 1 && s[k + 1] === c) {
            k++;
            continue;
          }
          break;
        }
        o.push(`<${tag}>${inline(s.slice(i + d.length, k), links, inLink, depth + 1)}</${tag}>`);
        i = k + d.length;
        return true;
      };
      if (c === "~" ? tryDelim("~~", "del") : tryDelim(c + c, "strong") || tryDelim(c, "em")) continue;
    }
    const run = matchAt(PLAIN, s, i);
    if (run) {
      let t = run[0];
      i += t.length;
      if (s[i] === "\n" && / {2,}$/.test(t)) {
        t = t.replace(/ +$/, "");
        o.push(escHtml(t), "<br>");
      } else o.push(escHtml(t));
      continue;
    }
    o.push(escHtml(c));
    i++;
  }
  return o.join("");
}

// ---------- Blocks ----------

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}> ?/;
const ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])([ \t]+|$)(.*)$/;
const TABLE_SEP = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const blank = (l: string) => !l.trim();
const indentOf = (l: string) => l.match(/^ */)![0].length;

function splitRow(line: string): string[] {
  let t = line.trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|") && !t.endsWith("\\|")) t = t.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  let code = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (ch === "\\" && t[i + 1] === "|") {
      cur += "|";
      i++;
      continue;
    }
    if (ch === "`") code = !code;
    if (ch === "|" && !code) {
      cells.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

interface Ctx {
  links: MdLinks;
  ids: Map<string, number>;
  depth: number;
}

function headingId(text: string, ctx: Ctx): string {
  const base = slug(plain(text));
  const n = ctx.ids.get(base) || 0;
  ctx.ids.set(base, n + 1);
  return "md-" + (n ? `${base}-${n}` : base);
}

function startsBlock(l: string, next: string | undefined): boolean {
  return FENCE.test(l) || ATX.test(l) || HR.test(l) || QUOTE.test(l) || ITEM.test(l) || (l.includes("|") && next !== undefined && TABLE_SEP.test(next) && next.includes("-"));
}

function blocks(lines: string[], ctx: Ctx, tight = false): string {
  if (ctx.depth > 20) return `<p>${escHtml(lines.join("\n"))}</p>`;
  ctx.depth++;
  let out = "";
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (blank(l)) {
      i++;
      continue;
    }
    // Fenced code
    const fence = l.match(FENCE);
    if (fence && !(fence[1][0] === "`" && fence[2].includes("`"))) {
      const ind = indentOf(l);
      const code: string[] = [];
      i++;
      while (i < lines.length) {
        const m = lines[i].match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
        if (m && m[1][0] === fence[1][0] && m[1].length >= fence[1].length) {
          i++;
          break;
        }
        code.push(lines[i].replace(new RegExp(`^ {0,${ind}}`), ""));
        i++;
      }
      const lang = fence[2].trim().split(/\s+/)[0].replace(/[^\w+#.-]/g, "");
      out += `<pre${lang ? ` data-lang="${escHtml(lang)}"` : ""}><code>${escHtml(code.join("\n"))}</code></pre>\n`;
      continue;
    }
    // Indented code
    if (/^( {4}|\t)/.test(l)) {
      const code: string[] = [];
      while (i < lines.length && (/^( {4}|\t)/.test(lines[i]) || blank(lines[i]))) code.push(lines[i++].replace(/^( {4}|\t)/, ""));
      while (code.length && blank(code[code.length - 1])) code.pop();
      out += `<pre><code>${escHtml(code.join("\n"))}</code></pre>\n`;
      continue;
    }
    const h = l.match(ATX);
    if (h) {
      const lvl = h[1].length;
      const text = (h[2] || "").trim();
      out += `<h${lvl} id="${escHtml(headingId(text, ctx))}">${inline(text, ctx.links)}</h${lvl}>\n`;
      i++;
      continue;
    }
    if (HR.test(l)) {
      out += "<hr>\n";
      i++;
      continue;
    }
    // Blockquote: its lines without "> ", and lazy continuation lines
    if (QUOTE.test(l)) {
      const inner: string[] = [];
      while (i < lines.length && !blank(lines[i]) && (QUOTE.test(lines[i]) || !startsBlock(lines[i], lines[i + 1]))) inner.push(lines[i++].replace(QUOTE, ""));
      out += `<blockquote>\n${blocks(inner, ctx)}</blockquote>\n`;
      continue;
    }
    // Lists
    const item = l.match(ITEM);
    if (item) {
      const ordered = /\d/.test(item[2]);
      const bullet = item[2].slice(-1);
      const items: string[][] = [];
      let loose = false;
      let cur: string[] = [];
      let contentIndent = 0;
      let sawBlank = false;
      while (i < lines.length) {
        const line = lines[i];
        const m = HR.test(line) ? null : line.match(ITEM);
        // A sibling item: same kind of marker, less indented than the current item's content
        if (m && (!cur.length || indentOf(line) < contentIndent) && /\d/.test(m[2]) === ordered && m[2].slice(-1) === bullet) {
          if (cur.length) items.push(cur);
          // A blank line between items makes the list loose (paragraphs)
          if (sawBlank && cur.length) loose = true;
          sawBlank = false;
          const pad = m[3].length;
          contentIndent = m[1].length + m[2].length + (pad >= 1 && pad <= 4 ? pad : 1);
          cur = [m[4] || ""];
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
      while (items.length && items[items.length - 1].length && blank(items[items.length - 1][items[items.length - 1].length - 1])) items[items.length - 1].pop();
      const start = ordered ? parseInt(item[2], 10) : 1;
      const tag = ordered ? "ol" : "ul";
      out += `<${tag}${ordered && start !== 1 ? ` start="${start}"` : ""}>\n`;
      for (const it of items) {
        let first = it[0] || "";
        let box = "";
        const task = first.match(/^\[([ xX])\][ \t]+/);
        if (task) {
          box = `<input type="checkbox" disabled${task[1] === " " ? "" : " checked"}> `;
          first = first.slice(task[0].length);
        }
        out += `<li${box ? ' class="task"' : ""}>${box}${blocks([first, ...it.slice(1)], ctx, !loose)}</li>\n`;
      }
      out += `</${tag}>\n`;
      continue;
    }
    // Tables
    if (l.includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]) && lines[i + 1].includes("-")) {
      const head = splitRow(l);
      const align = splitRow(lines[i + 1]).map((c) => (/^:-+:$/.test(c) ? "center" : /-+:$/.test(c) ? "right" : /^:-+/.test(c) ? "left" : ""));
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && !blank(lines[i]) && lines[i].includes("|") && !startsBlock(lines[i], undefined)) rows.push(splitRow(lines[i++]));
      const cell = (tag: string, c: string, k: number) => `<${tag}${align[k] ? ` align="${align[k]}"` : ""}>${inline(c, ctx.links)}</${tag}>`;
      out += `<table>\n<thead><tr>${head.map((c, k) => cell("th", c, k)).join("")}</tr></thead>\n`;
      if (rows.length) out += `<tbody>\n${rows.map((r) => `<tr>${head.map((_, k) => cell("td", r[k] || "", k)).join("")}</tr>`).join("\n")}\n</tbody>\n`;
      out += "</table>\n";
      continue;
    }
    // Paragraph (or a setext heading)
    const para: string[] = [];
    let setext = 0;
    while (i < lines.length && !blank(lines[i])) {
      if (para.length && /^ {0,3}=+[ \t]*$/.test(lines[i])) {
        setext = 1;
        i++;
        break;
      }
      if (para.length && /^ {0,3}-+[ \t]*$/.test(lines[i])) {
        setext = 2;
        i++;
        break;
      }
      if (para.length && startsBlock(lines[i], lines[i + 1])) break;
      para.push(lines[i].replace(/^ {0,3}/, ""));
      i++;
    }
    const text = para.join("\n").replace(/[ \t]+$/, "");
    if (setext) out += `<h${setext} id="${escHtml(headingId(text, ctx))}">${inline(text, ctx.links)}</h${setext}>\n`;
    else out += tight ? inline(text, ctx.links) + "\n" : `<p>${inline(text, ctx.links)}</p>\n`;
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

/** Safe HTML for a Markdown file of a repo (see the top of this file). */
export function renderRepoMarkdown(src: string, links: MdLinks): string {
  const text = String(src || "")
    .replace(/\r\n?/g, "\n")
    .replace(/\0/g, "�")
    // HTML comments spanning lines
    .replace(/<!--[\s\S]*?-->/g, "");
  return blocks(text.split("\n"), { links, ids: new Map(), depth: 0 });
}
