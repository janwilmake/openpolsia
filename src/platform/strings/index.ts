// The languages of the landing page, the start flow and sign-in. One file
// of strings each (en.ts says how), written ahead of time: nothing is
// translated when a page is asked for.
//
// Which one (langOf): the visitor's own choice (LANG_COOKIE: the language
// menu, or a landing page in that language), else what their browser asks
// for (Accept-Language), else English. Each language's landing page has its
// own address (/nl, /pt-br, ...); /start and /sign-in have one address and
// follow the visitor. The consent page (OAuth, connect-pages.ts) stays
// English: it is what people agree to.
import { en, type Strings } from "./en";
import { de } from "./de";
import { es } from "./es";
import { fr } from "./fr";
import { nl } from "./nl";
import { ptBr } from "./pt-br";

export type { Strings };
export const LANGS = { en, nl, "pt-br": ptBr, es, fr, de } satisfies Record<string, Strings>;
export type Lang = keyof typeof LANGS;
export const DEFAULT_LANG: Lang = "en";
export const LANG_CODES = Object.keys(LANGS) as Lang[];

/** Each language in itself (the menu), and its tag (html lang, hreflang) */
export const LANG_NAMES: Record<Lang, string> = { en: "English", nl: "Nederlands", "pt-br": "Português (Brasil)", es: "Español", fr: "Français", de: "Deutsch" };
export const langTag = (lang: Lang): string => (lang === "pt-br" ? "pt-BR" : lang);

/** The landing page's address in a language: English is the site's root */
export const landingPath = (lang: Lang): string => (lang === DEFAULT_LANG ? "/" : `/${lang}`);
export const landingLangOf = (path: string): Lang | null => LANG_CODES.find((l) => landingPath(l) === path) ?? null;

export const stringsOf = (lang: Lang): Strings => LANGS[lang];
export const isLang = (v: unknown): v is Lang => typeof v === "string" && Object.prototype.hasOwnProperty.call(LANGS, v);

export const LANG_COOKIE = "op_lang";

/** The visitor's saved choice, or null */
export function chosenLang(request: Request): Lang | null {
  const v = (request.headers.get("cookie") || "").match(/(?:^|;\s*)op_lang=([a-z-]{2,5})(?:;|$)/)?.[1];
  return isLang(v) ? v : null;
}

/** The first language the browser asks for that we have, or null */
export function browserLang(header: string | null): Lang | null {
  const asked = (header || "")
    .slice(0, 500)
    .split(",")
    .map((part, i) => {
      const [tag, ...params] = part.trim().toLowerCase().split(";");
      const q = Number(params.map((p) => p.trim().match(/^q=([\d.]+)$/)?.[1]).find(Boolean) ?? 1);
      return { tag: tag.trim(), q: Number.isFinite(q) ? q : 0, i };
    })
    .filter((x) => x.tag && x.q > 0)
    .sort((a, b) => b.q - a.q || a.i - b.i);
  for (const { tag } of asked) {
    const base = tag.split("-")[0];
    const lang = isLang(tag) ? tag : base === "pt" ? "pt-br" : base;
    if (isLang(lang)) return lang;
  }
  return null;
}

export const langOf = (request: Request): Lang => chosenLang(request) ?? browserLang(request.headers.get("accept-language")) ?? DEFAULT_LANG;

export function langCookie(lang: Lang, url: URL): string {
  return `${LANG_COOKIE}=${lang}; Path=/; Max-Age=${365 * 86400}; HttpOnly; SameSite=Lax${url.protocol === "https:" ? "; Secure" : ""}`;
}

/** A page's own address with the language menu's choice in it */
export function langHref(path: string, lang: Lang): string {
  return `${path}${path.includes("?") ? "&" : "?"}lang=${lang}`;
}

/** The language menu's links on pages with one address (?lang=nl): the
 *  choice saved, then the same page without it. null: not one of those. */
export function langSwitch(request: Request, url: URL): Response | null {
  const lang = url.searchParams.get("lang");
  if (lang === null || request.method !== "GET") return null;
  const to = new URL(url);
  to.searchParams.delete("lang");
  const headers = new Headers({ Location: to.pathname + to.search, "Cache-Control": "no-store" });
  if (isLang(lang)) headers.append("Set-Cookie", langCookie(lang, url));
  return new Response(null, { status: 303, headers });
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** A string with its {names} filled in, as plain text. */
export const fill = (s: string, vars: Record<string, string> = {}): string => s.replace(/\{(\w+)\}/g, (all, k) => vars[k] ?? all);

/** The same as HTML: escaped, *words* in `tag`. */
export const rich = (s: string, vars: Record<string, string> = {}, tag = "strong"): string =>
  esc(s)
    .replace(/\*([^*]+)\*/g, `<${tag}>$1</${tag}>`)
    .replace(/\{(\w+)\}/g, (all, k) => (vars[k] === undefined ? all : esc(vars[k])));

/** "... you accept our Terms and confirm you're 18+. · Privacy policy": a
 *  sentence with {terms} as HTML, a link (a new tab: nothing typed on the
 *  page is lost), then the privacy policy as a link of its own (something
 *  to read, not to accept; the DPA is part of the terms). {privacy} and
 *  {dpa} still work in a sentence that names them. The one source of these
 *  links: sign-in, the start flow, the consent page, a takeover, the
 *  dashboard. */
export function agreeHTML(lang: Lang, sentence: string): string {
  const words = stringsOf(lang).legal;
  const link = (path: string, word: string) => `<a href="/${path}" target="_blank" rel="noopener">${esc(word)}</a>`;
  const privacy = sentence.includes("{privacy}") ? "" : ` · ${link("privacy", words.privacy)}`;
  return rich(sentence).replace("{terms}", link("terms", words.terms)).replace("{privacy}", link("privacy", words.privacy)).replace("{dpa}", link("dpa", words.dpa)) + privacy;
}

/** The same in English for a page that isn't translated: "By allowing,", ... */
export const agreeEnglish = (by: string): string => agreeHTML("en", `${by} you accept our {terms} and confirm you're 18+.`);

/** The small language menu: no script, every link a page of its own.
 *  `href` says where a language's link goes. */
export function langMenu(lang: Lang, href: (l: Lang) => string): string {
  const links = LANG_CODES.map((l) => `<a href="${esc(href(l))}" lang="${langTag(l)}" hreflang="${langTag(l)}"${l === lang ? ' aria-current="true"' : ""}>${LANG_NAMES[l]}</a>`).join("");
  return `<details class="lang"><summary aria-label="${esc(stringsOf(lang).landing.language)}: ${LANG_NAMES[lang]}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.4 2.6 3.7 5.6 3.7 9s-1.3 6.4-3.7 9c-2.4-2.6-3.7-5.6-3.7-9S9.6 5.6 12 3z"/></svg>${lang.slice(0, 2).toUpperCase()}</summary><nav aria-label="${esc(stringsOf(lang).landing.language)}">${links}</nav></details>`;
}

/** Its look (needs the page's --paper, --ink, --muted and --rule) */
export const LANG_MENU_CSS = `
.lang{position:relative;margin:0;font:15px/1.3 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif}
.lang summary{display:flex;align-items:center;gap:6px;list-style:none;cursor:pointer;color:var(--muted);font-size:15px;padding:8px 4px;text-decoration:none}
.lang summary::-webkit-details-marker{display:none}
.lang summary:hover{color:var(--ink)}
.lang summary svg{width:17px;height:17px;flex:none}
.lang[open] summary{display:flex;color:var(--ink)}
.lang nav{position:absolute;align-items:stretch;justify-content:stretch;gap:0;right:0;top:100%;z-index:5;display:grid;min-width:190px;padding:6px;border:1px solid var(--rule);border-radius:12px;background:var(--paper);box-shadow:0 10px 30px rgba(0,0,0,.14)}
.lang nav a{display:block;padding:9px 12px;border-radius:8px;color:var(--ink);text-decoration:none;white-space:nowrap}
.lang nav a:hover{background:var(--rule)}
.lang nav a[aria-current]{font-weight:600}
.lang :focus-visible{outline:3px solid var(--forest);outline-offset:1px}
`;
