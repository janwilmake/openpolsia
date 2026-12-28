// The landing page (public/mcp.html, at / and at /mcp for browsers): one
// promise, the AIs it works with, and a field for their website or social
// with its sign-in window (join.ts homeForm): sign in, then their own AI
// interviews them and makes a 7-day plan (first-run.ts);
// under it a chat that shows what it does. /start stays for invites,
// MCP sign-ups and the links people have. Its texts
// come from strings/, a page per language (/nl, /pt-br, ...; English is /);
// written naming OpenPolsia, the worker serves it through brandText. Also here: the "Also works in" row of client logos on
// the signed-in /mcp page (account-pages.ts).

import { BRANDS, DEFAULT_BRAND, brandOfHost, type Brand } from "../brand";
import { BV } from "../entity";
import { sitePage } from "../site-seo";
import { LINKS_MAX } from "../founder-intro";
import { DEFAULT_LANG, LANG_CODES, LANG_MENU_CSS, chosenLang, fill, landingPath, langCookie, langMenu, langTag, rich, stringsOf, type Lang } from "../strings";
import { CLIENTS } from "./clients";
import { JOIN_FORM_CSS, JOIN_SCRIPT, PERSON_SCRIPT, SIGN_IN_WINDOW_CSS, fieldExamples, homeForm, joinForm, signInWindow, stickyStart } from "./join";
import { withMicrosoft } from "./sign-in-choices";
import { LOGOS_CSS, SITE, esc, logo } from "./site-kit";
import { withSiteChrome } from "./site-chrome";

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

/** What a sent form had, shown again with what to fix (waitlist.ts) */
export interface LandingForm {
  error?: string;
  url?: string;
  /** From a door page's form: on to the waiting list, as there */
  door?: boolean;
}

/** An app as on a phone's home screen (its icon, a rounded square), inside
 *  the line under the headline: it works from the phone */
const app = (si: string, name: string, bg: string) => `<span class="app"><span class="ic" style="background:${bg}">${logo({ si, hex: "#ffffff" }, "")}</span>${name}</span>`;
/** The demo's icon tiles (Cloudflare, Stripe, mail, the networks): one
 *  tile size, and each logo drawn in its own tight box (BOXES) at the same
 *  area (LOGO_AREA), so a wide cloud and a tall S weigh the same. The cloud
 *  goes nearly the tile's width: a plain mark next to Stripe's full tile */
interface TileIcon { si: string; name: string; hex?: string; cls?: string }
/** Each mark's box inside its 24x24 (Simple Icons; measured with getBBox) */
const BOXES: Record<string, [number, number, number, number]> = {
  cloudflare: [0, 6.573, 24, 10.854],
  stripe: [3.434, 0, 17.133, 24],
  instagram: [0, 0, 24, 24],
  tiktok: [1.574, 0, 20.851, 24],
  snapchat: [0, 0.792, 24, 22.416],
  linkedin: [0, 0, 24, 24],
  x: [0.258, 0, 23.484, 24],
  threads: [1.168, 0, 21.665, 24],
  mail: [2, 5, 20, 14]
};
/** px² at 1x: a square mark is 14 by 14 */
const LOGO_AREA = 196;
/** Width as drawn (px), where area alone isn't enough */
const LOGO_WIDTH: Record<string, number> = { cloudflare: 24 };
/** A mark's size (px): its box at LOGO_AREA, or at LOGO_WIDTH */
export function tileLogoSize(si: string): { w: number; h: number } {
  const [, , bw, bh] = BOXES[si];
  const a = bw / bh;
  const h = LOGO_WIDTH[si] ? LOGO_WIDTH[si] / a : Math.sqrt(LOGO_AREA / a);
  return { w: +(a * h).toFixed(2), h: +h.toFixed(2) };
}
const sized = (si: string, svg: string) => {
  const { w, h } = tileLogoSize(si);
  return svg.replace('viewBox="0 0 24 24"', `viewBox="${BOXES[si].join(" ")}"`).replace(/^<svg class="logo"/, `<svg class="logo" width="${w}" height="${h}"`).replace(' style="', ` style="width:${w}px;height:${h}px;`);
};
const tileIcon = (t: TileIcon) => `<span class="ti${t.cls ? " " + t.cls : ""}">${sized(t.si, logo({ si: t.si, ...(t.hex ? { hex: t.hex } : {}) }, t.name))}</span>`;
/** A plain mail app: a white envelope on blue (no one's brand) */
const mailTile = (name: string) =>
  `<span class="ti mail">${sized("mail", `<svg class="logo" viewBox="0 0 24 24" role="img" aria-label="${esc(name)}" style=""><rect x="2" y="5" width="20" height="14" rx="2.5" fill="#fff"/><path d="M3.2 6.6 12 13l8.8-6.4" fill="none" stroke="#2b7de9" stroke-width="1.8" stroke-linejoin="round"/></svg>`)}</span>`;
/** The networks in the demo's "Scheduled" step */
const NETS: TileIcon[] = [
  { si: "instagram", name: "Instagram" },
  { si: "tiktok", name: "TikTok" },
  // The yellow ghost with its outline, as in Snapchat's own logo
  { si: "snapchat", name: "Snapchat", cls: "snap" },
  // Its real logo (brand-icons.ts), not the site's "in" monogram
  { si: "linkedin", name: "LinkedIn" },
  { si: "x", name: "X" },
  { si: "threads", name: "Threads" }
];
/** The demo's example website, in scene 1: an address in blue, not a link
 *  (rosebakery.com is someone else's, parked) */
const DEMO_SITE = { label: "rosebakery.com" };
const siteLink = () => `<span class="site">${esc(DEMO_SITE.label)}</span>`;

/** Which company is behind the site, in the footer of Firmkit's home page
 *  (Jan, 28 Dec 2026: Twilio's reviewer looks for it there). Not on
 *  OpenPolsia's: that page stays as it is. */
export function runBy(lang: Lang, brand: Brand): string | undefined {
  if (brand.id !== BRANDS.firmkit.id) return undefined;
  // The country is in the text, in its language
  return fill(stringsOf(lang).landing.runBy, { ...BRAND, company: BV.name, address: BV.address.replace(/, the Netherlands$/, ""), kvk: BV.kvk });
}

export function landingHTML(page: string, lang: Lang = DEFAULT_LANG, form?: LandingForm, brand: Brand = DEFAULT_BRAND): string {
  const s = stringsOf(lang).landing;
  const text = (k: keyof typeof s, vars: Record<string, string> = BRAND) => esc(fill(s[k], vars));
  const parts: Record<string, string> = { lang: langTag(lang), langCode: lang, title: text("title"), description: text("description"), h1: rich(s.h1, BRAND, "em"),
    sub: text("sub").replace("{grokBot}", app("grok-bot", "Grok Bot", "#000")).replace("{claude}", app("claude", "Claude", "#D97757")),
    claudeLogo: logo({ si: "claude" }, ""), demoUsing: text("demoUsing", { brand: "OpenPolsia" }), demoPosts: text("demoPosts"), demoReplies: text("demoReplies"), demoReply: text("demoReply"),
    d1Ask: text("d1Ask"), d1Code: text("d1Code"), d1Live: text("d1Live", { site: "\u0000" }).replace("\u0000", siteLink()), d1Ask2: text("d1Ask2"), d1Form: text("d1Form"), d1Pay: text("d1Pay"),
    d2Call: text("d2Call"), d2Story: text("d2Story"), d2Sent: text("d2Sent"), d2Subject: text("d2Subject"), d2Draft: text("d2Draft"), d2To: text("d2To"), d2Send: text("d2Send"), d2Schedule: text("d2Schedule"), d3Ask: text("d3Ask"), d3Photo: text("d3Photo"),
    show1: text("demoShow", { n: "1" }), show2: text("demoShow", { n: "2" }), show3: text("demoShow", { n: "3" }), show4: text("demoShow", { n: "4" }),
    // Where the posts go (capabilities.ts NETWORK_STATUS; Snapchat as Jan asked)
    // Where the site runs and how it's paid, in the same tiles
    cloudflare: tileIcon({ si: "cloudflare", name: "Cloudflare" }),
    stripe: tileIcon({ si: "stripe", name: "Stripe", hex: "#ffffff", cls: "stripe" }),
    mail: mailTile("Email"),
    nets: NETS.map(tileIcon).join(""),
    logosCss: LOGOS_CSS, langCss: LANG_MENU_CSS,
  };
  // Their website or social, sign in, then the interview by their own AI
  // (first-run.ts). Also back here to fix what a POST to /waitlist sent (form)
  const phs = fieldExamples(lang);
  const field = { placeholder: phs[0], examples: phs, value: form?.url, error: form?.error };
  parts.joinForm = form?.door ? joinForm(lang, field) : homeForm(lang, field);
  parts.stickyStart = form ? "" : stickyStart(lang);
  parts.joinCss = JOIN_FORM_CSS + SIGN_IN_WINDOW_CSS;
  parts.signInWindow = signInWindow(lang);
  parts.joinScript = JOIN_SCRIPT + "\n" + PERSON_SCRIPT;
  // Every other text as it is
  for (const k of Object.keys(s) as (keyof typeof s)[]) if (!(k in parts)) parts[k] = text(k);
  // The site's header in its language, with the language menu (English is /:
  // its link saves the choice, or a Dutch browser would get Dutch there again)
  const menu = langMenu(lang, (l) => (l === DEFAULT_LANG ? `/?lang=${l}` : landingPath(l)));
  const filled = page.replace("<!--lp:head-->", head(lang, parts.title, parts.description)).replace(/\{\{(\w+)\}\}/g, (all, k) => parts[k] ?? all);
  return withSiteChrome(filled, { lang, path: "/", extra: menu, by: runBy(lang, brand) });
}

/** What the waiting list's block shows (waitlist.ts). error: about the
 *  number or the links, with what they typed (value); from: the page it is
 *  on, when that isn't the thank-you page */
export interface WaitlistView {
  phone?: string | null;
  links?: string[];
  error?: "phone" | "consent" | "failed" | "link" | "linkMany" | "linkFailed";
  value?: string;
  from?: "dashboard";
}

/** The waiting list's block: that they're on it, their links (add, remove)
 *  and Jan's call. One component for the thank-you page and the dashboard
 *  (account-pages.ts). Plain forms; the page's own colours. */
export function waitlistBlock(lang: Lang, v: WaitlistView = {}): string {
  const s = stringsOf(lang).landing;
  const hidden = `<input type="hidden" name="lang" value="${lang}">${v.from ? `<input type="hidden" name="from" value="${v.from}">` : ""}`;
  const links = v.links ?? [];
  const err = (text: string) => `<p class="err" role="alert">${esc(text)}</p>`;
  const linkErr = v.error === "link" ? err(s.badUrl) : v.error === "linkMany" ? err(fill(s.linksMany, { max: String(LINKS_MAX) })) : v.error === "linkFailed" ? err(s.linksFailed) : "";
  const label = (l: string) => l.replace(/^https:\/\/(www\.)?|\/$/g, "");
  const mine = links.length
    ? `<form method="post" action="/waitlist/links">${hidden}<ul>${links
        .map((l) => `<li><a href="${esc(l)}" target="_blank" rel="noopener nofollow ugc">${esc(label(l))}</a><button type="submit" name="remove" value="${esc(l)}" aria-label="${esc(fill(s.linksRemove, { link: label(l) }))}">×</button></li>`)
        .join("")}</ul></form>`
    : "";
  // A text area: pasted lines stay lines. Enter sends it (without script: the button)
  const add =
    links.length >= LINKS_MAX
      ? linkErr
      : `<form method="post" action="/waitlist/links">${hidden}
<label for="w-links">${esc(links.length ? s.linksAsk : s.linksFirst)}</label>
<div class="row"><textarea id="w-links" name="links" rows="1" required spellcheck="false" autocapitalize="off" autocomplete="url" inputmode="url" placeholder="${esc(`${s.phName}.com`)}" onkeydown="if(event.key==='Enter'&&!event.shiftKey&&!event.isComposing){event.preventDefault();this.form.requestSubmit()}">${esc(linkErr ? v.value ?? "" : "")}</textarea><button type="submit">${esc(s.linksAdd)}</button></div>
${linkErr}</form>`;
  const linksPart = `<div class="links">${mine}${add}</div>`;
  // Jan's call block: a number to call, or a time on /call
  const pick = `<a href="/call">${esc(s.callPick)}</a>`;
  const phoneErr = v.error === "phone" ? s.badPhone : v.error === "consent" ? s.callNeedOk : v.error === "failed" ? s.callFailed : "";
  const call = v.phone
    ? `<p class="got">${esc(fill(s.callGot, { phone: v.phone }))}</p>
<p>${pick}</p>`
    : `<form class="call" method="post" action="/waitlist/phone">
${hidden}
<label for="w-phone">${esc(s.callAsk)}</label>
<div class="row"><input id="w-phone" name="phone" type="tel" inputmode="tel" autocomplete="tel" maxlength="30" required placeholder="${esc(s.callPh)}" value="${esc(phoneErr ? v.value ?? "" : "")}"><button type="submit">${esc(s.callButton)}</button></div>
<label class="ok"><input type="checkbox" name="record" value="1" required> ${esc(s.callRecord)}</label>
${phoneErr ? err(phoneErr) : ""}<small>${esc(s.callOnly)}</small>
</form>
<p>${pick}</p>`;
  const said = `<p>${esc(s.thanks)}</p>
<p>${esc(s.thanksIdea)}</p>`;
  // Nothing from them yet: the field first
  return `<div class="wl" lang="${langTag(lang)}">
<h1>${esc(s.thanksTitle)}</h1>
${links.length ? `${said}\n${linksPart}` : `${linksPart}\n${said}`}
${call}
</div>`;
}

/** Its look (needs the page's --paper, --ink, --muted and --forest) */
export const WAITLIST_CSS = `
.wl{max-width:34em;overflow-wrap:anywhere}
.wl form{display:block;width:100%}
.wl p,.wl form,.wl ul{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif}
.wl p{font-size:18px;line-height:1.55;color:var(--muted);margin-top:16px}
.wl a{color:var(--forest);text-underline-offset:3px}
.wl .links,.wl .call{margin-top:28px}
.wl label{display:block;font-size:18px;color:var(--ink);margin-bottom:10px}
.wl .row{display:flex;gap:8px;align-items:flex-start}
.wl .row input,.wl .row textarea{flex:1;min-width:0;width:auto;font:inherit;font-size:17px;line-height:22px;color:var(--ink);background:transparent;border:1px solid var(--muted);border-radius:24px;padding:12px 18px}
.wl .row textarea{height:48px;max-height:160px;resize:none;field-sizing:content;min-height:48px}
.wl .row button{font:inherit;font-weight:700;color:var(--paper);background:var(--ink);border:0;border-radius:999px;height:48px;padding:0 20px;cursor:pointer;white-space:nowrap}
.wl ul{list-style:none;margin:0 0 16px;padding:0}
.wl li{display:flex;align-items:center;gap:8px;font-size:17px;line-height:1.35;margin:0}
.wl li a{min-width:0;padding:6px 0}
.wl li button{flex:none;font:inherit;font-size:20px;line-height:1;width:36px;height:36px;color:var(--muted);background:none;border:0;border-radius:999px;cursor:pointer}
.wl li button:hover{color:var(--ink)}
.wl small{display:block;font-size:13px;color:var(--muted);margin-top:8px}
.wl .ok{display:flex;gap:8px;align-items:flex-start;font-size:15px;color:var(--muted);margin:12px 0 0}
.wl .ok input{flex:none;margin-top:4px;width:16px;height:16px;padding:0;accent-color:var(--forest)}
.wl .err{color:#b3261e;font-size:15px;margin-top:8px}
@media (prefers-color-scheme:dark){.wl .err{color:#ff9d92}}
.wl .got{color:var(--ink)}`;

/** After the waiting list's form (waitlist.ts): the block, and home. In the
 *  landing page's look. The brand only in the title: never brandText over
 *  it, which would change an address of theirs that names the other brand. */
export function waitlistThanksHTML(lang: Lang, v: WaitlistView, brand: Brand): string {
  const s = stringsOf(lang).landing;
  return `<!DOCTYPE html>
<html lang="${langTag(lang)}">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<meta name="robots" content="noindex" />
<title>${esc(s.thanksTitle)} · ${esc(brand.name)}</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>
:root{--paper:#f7f5ef;--ink:#14130f;--muted:#6b6a62;--forest:#2f5d46}
@media (prefers-color-scheme:dark){:root{--paper:#10120f;--ink:#ecebe5;--muted:#9a9a92;--forest:#8fc3a5}}
*{margin:0;padding:0;box-sizing:border-box}
body{background:var(--paper);color:var(--ink);font-family:Georgia,'Times New Roman',serif;min-height:100vh;display:grid;grid-template-columns:minmax(0,1fr);place-items:center;padding:28px}
main{width:100%;max-width:34em}
h1{font-size:clamp(30px,5vw,46px);line-height:1.15;letter-spacing:-1px}
main>p{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:18px;margin-top:16px}
main>p a{color:var(--forest);text-underline-offset:3px}${WAITLIST_CSS}
</style>
</head>
<body>
<main>
${waitlistBlock(lang, v)}
<p><a href="${landingPath(lang)}">${esc(s.home)}</a></p>
</main>
</body>
</html>`;
}

/** The landing page as it is served, in the host's brand. One address (/)
 *  can answer in more than one language, so no shared cache keeps it. A
 *  page of one language (/nl) also saves that choice, for /start.
 *  microsoft: its button in the sign-in window (auth.ts microsoftOn). */
export function landingServer(page: string): (request: Request, url: URL, lang: Lang, microsoft: boolean, form?: LandingForm) => Response {
  const pages = new Map<string, string>();
  return (request, url, lang, microsoft, form) => {
    const brand = brandOfHost(url.hostname);
    const key = lang + microsoft + brand.id;
    if (form) {
      // What they typed goes in after the brand's names: never rewritten with them
      const URL_AT = "\uE000u\uE000";
      const shown = withMicrosoft(landingHTML(page, lang, { ...form, url: form.url && URL_AT }, brand), microsoft);
      const html = sitePage(shown, brand, landingPath(lang)).replace(URL_AT, () => esc(form.url!));
      return new Response(html, { status: 400, headers: { "Content-Type": "text/html;charset=utf-8", "Content-Language": langTag(lang), "Cache-Control": "no-store" } });
    }
    if (!pages.has(key)) pages.set(key, withMicrosoft(landingHTML(page, lang, undefined, brand), microsoft));
    const headers = new Headers({ "Content-Type": "text/html;charset=utf-8", "Content-Language": langTag(lang), "Cache-Control": "private, no-cache", Vary: "Accept, Accept-Language, Cookie" });
    if (lang !== DEFAULT_LANG && url.pathname === landingPath(lang) && chosenLang(request) !== lang) headers.append("Set-Cookie", langCookie(lang, url));
    // Its addresses for search engines on SEO_HOME (site-seo.ts), also at /mcp?ref=...
    return new Response(sitePage(pages.get(key)!, brand, landingPath(lang)), { headers });
  };
}
