// /terms, /privacy, /security, /dpa, /domain-data and /docs (and its guides) in the site's look
// (site-kit.ts: its menu, footer, paper and ink, light or dark), as a
// reading page: one column of comfortable width, tables and code styled,
// and on /docs a list of its sections ("On this page").
//
// The pages stay as they are in public/ (their own standalone look): the
// terms and privacy texts are hashed as written (terms-versions.ts: a
// published version's hash is of the page as renderLegalPage renders it),
// so the look is put on when the worker serves them. Only the part between
// the page's own header and footer is kept, word for word, every id with
// it; the page's own <title> and meta tags too (no canonical or og: added
// where the page has none). The first <h2> (the page's name) becomes the
// <h1>. A page without the expected header or footer is served as written.

import { FOOTER_CSS, footerHTML, page } from "./site-kit";
import { FOOTER } from "./guides";

/** The pages served in this look, and which get the list of sections */
export const INFO_PAGES: Record<string, { toc?: boolean }> = {
  "/terms": {},
  "/privacy": {},
  "/security": {},
  "/dpa": {},
  "/domain-data": {},
  "/docs": { toc: true },
  "/docs/google-workspace-mail": {},
  "/docs/microsoft-365-mail": {}
};

const CSS = `
.doc-wrap{padding-top:44px;display:grid;grid-template-columns:minmax(0,44rem);justify-content:center}
.doc-wrap.has-toc{grid-template-columns:200px minmax(0,44rem);grid-template-areas:"toc head" "toc doc";column-gap:56px}
.has-toc .doc-head{grid-area:head;margin-bottom:18px}
.has-toc .doc{grid-area:doc}
.doc-head h1,.doc h1{font-size:clamp(36px,4.6vw,52px);line-height:1.06}
.doc{font-size:17px;line-height:1.7;min-width:0}
.doc>:first-child{margin-top:0}
.doc .updated{color:var(--muted);font-size:15px;margin-top:10px}
.doc h3{font-size:clamp(21px,2.2vw,24px);line-height:1.25;margin-top:44px;scroll-margin-top:20px}
.doc p,.doc ul,.doc ol,.doc pre{margin-top:14px}
.doc h3+p,.doc h3+ul,.doc h3+ol,.doc h3+.tbl{margin-top:10px}
.doc ul,.doc ol{padding-left:22px;display:grid;gap:8px}
.doc li::marker{color:var(--forest)}
.doc a{color:var(--forest)}
.doc strong{font-weight:650}
.doc pre{background:var(--code);color:var(--codeink);border-radius:14px;padding:14px 18px;font:14px/1.6 var(--mono);white-space:pre-wrap;overflow-wrap:anywhere}
.doc .tbl{margin-top:16px;border-radius:14px}
.doc table{font-size:15px;line-height:1.55}
.doc th,.doc td{padding:11px 16px}
.doc th:has(+td){background:var(--card2);color:var(--ink);font-size:14.5px;white-space:nowrap;width:1%}
.doc td code{font-size:12px;line-height:2;overflow-wrap:anywhere}
.doc td:first-child{width:30%}
.doc table.subs td:first-child{width:24%}
.doc table.subs td:last-child{width:18%;color:var(--muted)}
.toc{grid-area:toc;align-self:start;position:sticky;top:24px;font-size:14px}
.toc b{display:block;font:600 12px var(--sans);text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin-bottom:10px}
.toc ol{list-style:none;border-left:1px solid var(--rule)}
.toc a{display:block;padding:5px 0 5px 14px;margin-left:-1px;border-left:2px solid transparent;color:var(--muted);text-decoration:none;line-height:1.35}
.toc a:hover{color:var(--ink);border-left-color:var(--forest)}
@media (max-width:900px){
  .doc-wrap,.doc-wrap.has-toc{grid-template-columns:minmax(0,1fr);grid-template-areas:"head" "toc" "doc"}
  .has-toc .doc-head{margin-bottom:0}
  .toc{position:static;margin:16px 0 26px;font-size:13px}
  .toc b{margin-bottom:8px}
  .toc ol{display:flex;flex-wrap:wrap;gap:6px;border:0}
  .toc a{border:1px solid var(--rule);border-radius:999px;padding:3px 10px;margin:0;background:var(--card)}
}
@media (max-width:680px){
  .doc-wrap{padding-top:28px}
  .doc{font-size:16.5px}
  .doc th,.doc td{padding:10px 12px}
  .doc tr:has(>th+td){display:grid}
  .doc th:has(+td){width:auto;border-bottom:0;padding-bottom:2px}
  .doc td:first-child,.doc table.subs td:first-child,.doc table.subs td:last-child{width:auto}
}
`;

/** Where a static page of public/ gets the site's footer (pricing.html):
 *  replaced when the worker serves it (withSiteFooter), so there is one
 *  footer and it can't drift */
export const SITE_FOOTER_MARKER = "<!--site:footer-->";

/** A static page with SITE_FOOTER_MARKER: the site's footer there, its CSS
 *  in the head. Without the marker, the page as it is. */
export function withSiteFooter(html: string): string {
  if (!html.includes(SITE_FOOTER_MARKER)) return html;
  return html.replace("</head>", `<style>${FOOTER_CSS}</style>\n</head>`).replace(SITE_FOOTER_MARKER, footerHTML(FOOTER));
}

/** The page's text between its header and footer, with its <title> and
 *  meta tags; null when it isn't one of these pages. */
function partsOf(html: string): { head: string; title: string; description: string; content: string } | null {
  const head = html.match(/<head>([\s\S]*?)<\/head>/)?.[1];
  const header = html.match(/<div class="header">[\s\S]*?<\/div>/);
  const end = html.lastIndexOf('<hr class="divider" />');
  if (!head || !header || header.index === undefined || end < header.index) return null;
  const tags = head
    .replace(/<style>[\s\S]*?<\/style>/g, "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^<meta (charset|name="viewport")|^<link rel="(icon|apple-touch-icon)"/.test(l));
  return {
    head: tags.join("\n  "),
    title: head.match(/<title>([\s\S]*?)<\/title>/)?.[1] ?? "",
    description: head.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? "",
    content: html.slice(header.index + header[0].length, end).trim()
  };
}

/** A page of public/ (terms, privacy, security, dpa, docs; markers already
 *  filled) in the site's look. `path`: where it is served. */
export function inSiteLook(html: string, path: string, o: { toc?: boolean } = {}): string {
  const p = partsOf(html);
  if (!p) return html;
  // The page's name, its first <h2>, is the <h1>
  const named = p.content.replace(/<h2>([\s\S]*?)<\/h2>/, "<h1>$1</h1>");
  // Tables in the site's table box, scrolling sideways on a narrow screen
  const content = named.replace(/<table([^>]*)>/g, '<div class="tbl"><div class="tbl-scroll"><table$1>').replace(/<\/table>/g, "</table></div></div>");
  const sections = o.toc ? [...content.matchAll(/<h3 id="([^"]+)">([\s\S]*?)<\/h3>/g)] : [];
  let body: string;
  if (sections.length >= 4) {
    const h1 = content.match(/^\s*<h1>[\s\S]*?<\/h1>/);
    const toc = `<nav class="toc" aria-label="On this page"><b>On this page</b><ol>${sections.map(([, id, t]) => `<li><a href="#${id}">${t}</a></li>`).join("")}</ol></nav>`;
    body = h1
      ? `<div class="wrap doc-wrap has-toc"><header class="doc-head">${h1[0].trim()}</header>${toc}<article class="doc">${content.slice(h1[0].length)}</article></div>`
      : `<div class="wrap doc-wrap"><article class="doc">${content}</article></div>`;
  } else {
    body = `<div class="wrap doc-wrap"><article class="doc">${content}</article></div>`;
  }
  return page({ path, title: p.title, description: p.description, head: p.head, body, footer: FOOTER, css: CSS });
}
