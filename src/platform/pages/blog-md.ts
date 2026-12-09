// The blog's markdown (blog/*.md) as HTML: a small renderer for what the
// posts use, nothing more. Posts are ours (in the repo), not visitors', but
// their text is still escaped: only raw HTML blocks (a line that starts
// with "<", up to the next blank line) and {{diagram:<name>}} lines (the
// SVGs of blog-diagrams.ts) go out as written.
//
// Blocks: front matter (--- key: value --- at the top), # to #### headings
// (h2 and h3 get ids, for the "On this page" list and links), paragraphs,
// "- " and "1. " lists (one level; an indented line continues the item),
// "> " quotes, ``` fenced code (a language after the fence is shown as a
// label), | tables | with a |---| row (":--:" aligns), "---" rules.
// Inline: `code`, **bold**, *italic*, [text](url), and a line break at a
// line's end "  ".

export interface FrontMatter {
  title: string;
  date: string;
  author: string;
  summary: string;
  [k: string]: string;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The front matter and the markdown after it. Throws when a field the
 *  blog needs is missing (the checks load every post). */
export function splitFrontMatter(src: string): { meta: FrontMatter; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(src);
  if (!m) throw new Error("a blog post starts with front matter (--- title, date, author, summary ---)");
  const meta: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([a-zA-Z][\w-]*):\s*(.*)$/.exec(line);
    if (!kv) continue;
    meta[kv[1]] = kv[2].replace(/^"(.*)"$/, "$1").trim();
  }
  for (const k of ["title", "date", "author", "summary"]) if (!meta[k]) throw new Error(`blog front matter: ${k} is missing`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(meta.date)) throw new Error(`blog front matter: date ${meta.date} isn't YYYY-MM-DD`);
  return { meta: meta as FrontMatter, body: src.slice(m[0].length) };
}

/** An id for a heading: its words, lower case, joined by "-" */
export const slugOf = (text: string) =>
  text
    .replace(/<[^>]+>/g, "")
    .replace(/&[a-z]+;/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "section";

/** Inline markdown of escaped-later text */
export function inline(s: string): string {
  const codes: string[] = [];
  // Code spans first: nothing inside them is markdown
  let t = s.replace(/`([^`]+)`/g, (_, c) => {
    codes.push(`<code>${esc(c)}</code>`);
    return `\u0000${codes.length - 1}\u0000`;
  });
  t = esc(t);
  t = t.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, href) => {
    const h = href.replace(/&amp;/g, "&");
    const ok = /^(https?:\/\/|\/|#|mailto:)/.test(h);
    const ext = /^https?:\/\//.test(h);
    return ok ? `<a href="${esc(h)}"${ext ? ' rel="noopener"' : ""}>${label}</a>` : label;
  });
  t = t.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  t = t.replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?![*\w])/g, "$1<em>$2</em>");
  t = t.replace(/ {2}$/gm, "<br>");
  return t.replace(/\u0000(\d+)\u0000/g, (_, i) => codes[Number(i)]);
}

export interface Rendered {
  html: string;
  /** The h2s, for the "On this page" list */
  sections: { id: string; text: string }[];
  /** Words of prose (code and diagrams left out): the reading time */
  words: number;
}

/** The body of a post as HTML. `diagram(name)` gives a diagram's figure,
 *  or throws for an unknown name. */
export function renderMarkdown(md: string, diagram: (name: string) => string): Rendered {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  const sections: { id: string; text: string }[] = [];
  const used = new Set<string>();
  let words = 0;
  const count = (s: string) => (words += s.split(/\s+/).filter(Boolean).length);
  const idFor = (text: string) => {
    let id = slugOf(text);
    for (let n = 2; used.has(id); n++) id = `${slugOf(text)}-${n}`;
    used.add(id);
    return id;
  };
  let i = 0;
  const blank = (l: string | undefined) => l === undefined || l.trim() === "";
  while (i < lines.length) {
    const line = lines[i];
    if (blank(line)) {
      i++;
      continue;
    }
    // Fenced code
    const fence = /^```\s*([\w+-]*)\s*$/.exec(line);
    if (fence) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) code.push(lines[i++]);
      i++;
      const lang = fence[1];
      out.push(`<div class="code">${lang ? `<span class="code-lang">${esc(lang)}</span>` : ""}<pre><code>${esc(code.join("\n"))}</code></pre></div>`);
      continue;
    }
    // A diagram
    const dg = /^\{\{diagram:([a-z0-9-]+)\}\}\s*$/.exec(line);
    if (dg) {
      out.push(diagram(dg[1]));
      i++;
      continue;
    }
    // Raw HTML, up to a blank line
    if (/^<[a-zA-Z!/]/.test(line)) {
      const block: string[] = [];
      while (i < lines.length && !blank(lines[i])) block.push(lines[i++]);
      const html = block.join("\n");
      count(html.replace(/<[^>]+>/g, " "));
      out.push(html);
      continue;
    }
    // Headings
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) {
      const level = h[1].length;
      const text = inline(h[2].trim());
      count(h[2]);
      if (level === 2 || level === 3) {
        const id = idFor(h[2]);
        if (level === 2) sections.push({ id, text: h[2].replace(/`/g, "") });
        out.push(`<h${level} id="${id}"><a class="anchor" href="#${id}" aria-hidden="true" tabindex="-1">#</a>${text}</h${level}>`);
      } else out.push(`<h${level}>${text}</h${level}>`);
      i++;
      continue;
    }
    // A rule
    if (/^-{3,}\s*$/.test(line)) {
      out.push("<hr>");
      i++;
      continue;
    }
    // A table
    if (/^\|/.test(line) && /^\|?\s*:?-{3,}/.test(lines[i + 1] || "")) {
      const cells = (l: string) =>
        l
          .trim()
          .replace(/^\||\|$/g, "")
          .split("|")
          .map((c) => c.trim());
      const head = cells(line);
      const align = cells(lines[i + 1]).map((c) => (/^:-+:$/.test(c) ? "center" : /-+:$/.test(c) ? "right" : ""));
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && /^\|/.test(lines[i])) rows.push(cells(lines[i++]));
      const td = (tag: string, c: string, k: number) => `<${tag}${align[k] ? ` style="text-align:${align[k]}"` : ""}>${inline(c)}</${tag}>`;
      rows.forEach((r) => r.forEach(count));
      out.push(
        `<div class="tbl"><div class="tbl-scroll"><table><thead><tr>${head.map((c, k) => td("th", c, k)).join("")}</tr></thead><tbody>${rows
          .map((r) => `<tr>${r.map((c, k) => td("td", c, k)).join("")}</tr>`)
          .join("")}</tbody></table></div></div>`
      );
      continue;
    }
    // A quote
    if (/^>\s?/.test(line)) {
      const q: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) q.push(lines[i++].replace(/^>\s?/, ""));
      count(q.join(" "));
      out.push(`<blockquote>${q.join("\n").split(/\n\s*\n/).map((p) => `<p>${inline(p.replace(/\n/g, " "))}</p>`).join("")}</blockquote>`);
      continue;
    }
    // Lists
    const ul = /^[-*]\s+/.test(line);
    const ol = /^\d+\.\s+/.test(line);
    if (ul || ol) {
      const items: string[] = [];
      const start = ol ? Number(/^(\d+)/.exec(line)![1]) : 1;
      const itemRe = ul ? /^[-*]\s+/ : /^\d+\.\s+/;
      while (i < lines.length && (itemRe.test(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && items.length))) {
        if (itemRe.test(lines[i])) items.push(lines[i].replace(itemRe, ""));
        else items[items.length - 1] += " " + lines[i].trim();
        i++;
      }
      items.forEach(count);
      const tag = ul ? "ul" : "ol";
      out.push(`<${tag}${ol && start !== 1 ? ` start="${start}"` : ""}>${items.map((it) => `<li>${inline(it)}</li>`).join("")}</${tag}>`);
      continue;
    }
    // A paragraph: up to a blank line or another block
    const para: string[] = [];
    while (i < lines.length && !blank(lines[i]) && !/^(#{1,4}\s|```|\{\{diagram:|[-*]\s|\d+\.\s|>\s?|\|)/.test(lines[i])) para.push(lines[i++]);
    if (!para.length) {
      // A line no rule took (a lone "|" line): as text
      para.push(lines[i++]);
    }
    count(para.join(" "));
    out.push(`<p>${inline(para.join("\n")).replace(/\n/g, " ").replace(/<br> /g, "<br>")}</p>`);
  }
  return { html: out.join("\n"), sections, words };
}
