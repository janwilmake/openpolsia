// The landing page (public/mcp.html, at / and at /mcp for browsers): one
// promise and one button, Get started (/start, start-flow.ts), and a quiet link
// to how it was built (the blog). Its texts
// come from strings/, a page per language (/nl, /pt-br, ...; English is /);
// written naming OpenPolsia, the worker serves it through brandText. Also here: the "Also works in" row of client logos on
// the signed-in /mcp page (account-pages.ts).

import { brandOfHost } from "../brand";
import { sitePage } from "../site-seo";
import { DEFAULT_LANG, LANG_CODES, LANG_MENU_CSS, chosenLang, fill, landingPath, langCookie, langMenu, langTag, rich, stringsOf, type Lang } from "../strings";
import { CLIENTS } from "./clients";
import { LOGOS_CSS, SITE, esc, logo } from "./site-kit";

/** The clients in the "Also works in" row, in the start flow's order: the
 *  ones that work on a phone, then ChatGPT; no developer tools. The rest are
 *  "+N" */
const ALSO = ["/grok", "/poke", "/pally", "/gemini", "/grok-bot", "/raycast", "/chatgpt", "/perplexity"];

/** The "Also works in" row's look, with the logos' (needs the page's
 *  --sans, --muted, --rule and --ink) */
export const ALSO_CSS = `${LOGOS_CSS}
.also{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-top:22px;font-family:var(--sans);font-size:13px;color:var(--muted)}
.also span{margin-right:4px}
.also .tile{width:34px;height:34px;border-radius:9px;transition:transform .15s ease}
.also .tile:hover{transform:translateY(-2px)}
.also .tile .logo{width:18px;height:18px}
.also .more{display:inline-grid;place-items:center;height:34px;padding:0 10px;border-radius:9px;border:1px solid var(--rule);color:var(--ink);text-decoration:none;font-weight:600}
`;

/** "Also works in": the clients' logos, each to its guide, and "+N" to
 *  /agents for the rest (Claude has the big button). */
export function alsoWorksIn(): string {
  const shown = ALSO.map((p) => CLIENTS.find((c) => c.path === p)!).filter(Boolean);
  const rest = CLIENTS.length - shown.length - 1;
  return `<div class="also"><span>Also works in</span>${shown.map((c) => `<a class="tile" href="${c.path}" title="${c.name}">${logo(c.logo, c.name)}</a>`).join("")}<a class="more" href="/agents" title="All AI clients">+${rest}</a></div>`;
}

const BRAND = { brand: "Open Polsia" };

/** Its canonical address, the other languages', and how it looks when shared */
const head = (lang: Lang, title: string, description: string) => `<link rel="canonical" href="${SITE}${landingPath(lang)}" />
  ${LANG_CODES.map((l) => `<link rel="alternate" hreflang="${langTag(l)}" href="${SITE}${landingPath(l)}" />`).join("\n  ")}
  <link rel="alternate" hreflang="x-default" href="${SITE}/" />
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="OpenPolsia" />
  <meta property="og:title" content="${title}" />
  <meta property="og:description" content="${description}" />
  <meta property="og:url" content="${SITE}${landingPath(lang)}" />
  <meta property="og:image" content="${SITE}/logo-1024.png" />
  <meta name="twitter:card" content="summary" />`;

export function landingHTML(page: string, lang: Lang = DEFAULT_LANG): string {
  const s = stringsOf(lang).landing;
  const text = (k: keyof typeof s) => esc(fill(s[k], BRAND));
  const parts: Record<string, string> = { lang: langTag(lang), title: text("title"), description: text("description"), h1: rich(s.h1, BRAND, "em"), sub: text("sub"), cta: text("cta"), story: text("story"), signIn: text("signIn"), only: text("only"),
    langCss: LANG_MENU_CSS,
    // English is /: its link saves the choice, or a Dutch browser would get Dutch there again
    menu: langMenu(lang, (l) => (l === DEFAULT_LANG ? `/?lang=${l}` : landingPath(l))),
    english: lang === DEFAULT_LANG ? "" : `<span>${text("english")}</span>` };
  return page.replace("<!--lp:head-->", head(lang, parts.title, parts.description)).replace(/\{\{(\w+)\}\}/g, (all, k) => parts[k] ?? all);
}

/** The landing page as it is served, in the host's brand. One address (/)
 *  can answer in more than one language, so no shared cache keeps it. A
 *  page of one language (/nl) also saves that choice, for /start. */
export function landingServer(page: string): (request: Request, url: URL, lang: Lang) => Response {
  const pages = new Map<Lang, string>();
  return (request, url, lang) => {
    if (!pages.has(lang)) pages.set(lang, landingHTML(page, lang));
    const headers = new Headers({ "Content-Type": "text/html;charset=utf-8", "Content-Language": langTag(lang), "Cache-Control": "private, no-cache", Vary: "Accept, Accept-Language, Cookie" });
    if (lang !== DEFAULT_LANG && url.pathname === landingPath(lang) && chosenLang(request) !== lang) headers.append("Set-Cookie", langCookie(lang, url));
    // Its addresses for search engines on SEO_HOME (site-seo.ts), also at /mcp?ref=...
    return new Response(sitePage(pages.get(lang)!, brandOfHost(url.hostname), landingPath(lang)), { headers });
  };
}
