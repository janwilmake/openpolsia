// The landing page (public/mcp.html, at / and at /mcp for browsers): one
// promise, the AIs it works with, and the waiting list's form: a website or
// social profile and GO (POST /waitlist, waitlist.ts: sign in, then the
// thank-you page; no AI to connect yet, Jan onboards people one by one);
// under it a chat that shows what it does. /start stays for invites,
// MCP sign-ups and the links people have. Its texts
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

/** What a sent form had, shown again with what to fix (waitlist.ts) */
export interface LandingForm {
  error: string;
  url: string;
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
/** The demo's example website, a link in scene 1. rosebakery.com is
 *  someone else's (parked): href "#" (goes nowhere) until there is a demo
 *  bakery of ours to point at */
const DEMO_SITE = { label: "rosebakery.com", href: "#" };
/** Its products' prices (EUR): sourdough loaf, croissant, cinnamon roll, cardamom bun */
const DEMO_PRICES = [6.5, 2.4, 3.2, 3];
const siteLink = () => `<a class="site" href="${esc(DEMO_SITE.href)}"${DEMO_SITE.href === "#" ? "" : ' target="_blank" rel="noopener"'}>${esc(DEMO_SITE.label)}</a>`;

export function landingHTML(page: string, lang: Lang = DEFAULT_LANG, form?: LandingForm): string {
  const s = stringsOf(lang).landing;
  const text = (k: keyof typeof s, vars: Record<string, string> = BRAND) => esc(fill(s[k], vars));
  const parts: Record<string, string> = { lang: langTag(lang), langCode: lang, title: text("title"), description: text("description"), h1: rich(s.h1, BRAND, "em"),
    sub: text("sub").replace("{grokBot}", app("grok-bot", "Grok Bot", "#000")).replace("{claude}", app("claude", "Claude", "#D97757")),
    url: text("url"), cta: text("cta"), signIn: text("signIn"),
    urlValue: esc(form?.url ?? ""), error: form ? `<p class="err" role="alert">${esc(form.error)}</p>` : "",
    claudeLogo: logo({ si: "claude" }, ""), demoUsing: text("demoUsing", { brand: "OpenPolsia" }), demoPosts: text("demoPosts"), demoReplies: text("demoReplies"), demoReply: text("demoReply"),
    d1Ask: text("d1Ask"), d1Code: text("d1Code"), d1Live: text("d1Live", { site: "\u0000" }).replace("\u0000", siteLink()), d1Ask2: text("d1Ask2"), d1Form: text("d1Form"), d1Pay: text("d1Pay"),
    d2Call: text("d2Call"), d2Story: text("d2Story"), d2Sent: text("d2Sent"), d2Subject: text("d2Subject"), d2Draft: text("d2Draft"), d2To: text("d2To"), d2Send: text("d2Send"), d2Schedule: text("d2Schedule"), d3Ask: text("d3Ask"), d3Photo: text("d3Photo"),
    show1: text("demoShow", { n: "1" }), show2: text("demoShow", { n: "2" }), show3: text("demoShow", { n: "3" }),
    // Where the posts go (capabilities.ts NETWORK_STATUS; Snapchat as Jan asked)
    // Where the site runs and how it's paid, in the same tiles
    cloudflare: tileIcon({ si: "cloudflare", name: "Cloudflare" }),
    stripe: tileIcon({ si: "stripe", name: "Stripe", hex: "#ffffff", cls: "stripe" }),
    mail: mailTile("Email"),
    nets: NETS.map(tileIcon).join(""),
    logosCss: LOGOS_CSS, langCss: LANG_MENU_CSS,
    // English is /: its link saves the choice, or a Dutch browser would get Dutch there again
    menu: langMenu(lang, (l) => (l === DEFAULT_LANG ? `/?lang=${l}` : landingPath(l))),
    english: lang === DEFAULT_LANG ? "" : `<span>${text("english")}</span>` };
  // The demo bakery's prices, in the page's language
  const eur = new Intl.NumberFormat(langTag(lang), { style: "currency", currency: "EUR" });
  DEMO_PRICES.forEach((p, i) => (parts[`price${i + 1}`] = esc(eur.format(p))));
  parts.siteLabel = esc(DEMO_SITE.label);
  // The URL field's example per scene: the demo's site, then a profile on each
  const phs = [DEMO_SITE.label, `instagram.com/${s.phName}`, `linkedin.com/in/${s.phName}`];
  parts.ph1 = esc(phs[0]);
  parts.phs = esc(phs.join("|"));
  // Every other text as it is (the demo site and the newsletter in the modal)
  for (const k of Object.keys(s) as (keyof typeof s)[]) if (!(k in parts)) parts[k] = text(k);
  return page.replace("<!--lp:head-->", head(lang, parts.title, parts.description)).replace(/\{\{(\w+)\}\}/g, (all, k) => parts[k] ?? all);
}

/** After the waiting list's form (waitlist.ts): one line, and home. In the
 *  landing page's look; written naming OpenPolsia (brandText). */
export function waitlistThanksHTML(lang: Lang, call: { phone?: string | null; error?: "phone" | "consent" | "failed"; value?: string } = {}): string {
  const s = stringsOf(lang).landing;
  // Jan's call block (waitlist.ts): a number to call, or a time on /call
  const pick = `<a href="/call">${esc(s.callPick)}</a>`;
  const callBlock = call.phone
    ? `<p class="got">${esc(fill(s.callGot, { phone: call.phone }))}</p>
<p>${pick}</p>`
    : `<form class="call" method="post" action="/waitlist/phone">
<input type="hidden" name="lang" value="${lang}">
<label for="w-phone">${esc(s.callAsk)}</label>
<div class="row"><input id="w-phone" name="phone" type="tel" inputmode="tel" autocomplete="tel" maxlength="30" required placeholder="${esc(s.callPh)}" value="${esc(call.value ?? "")}"><button type="submit">${esc(s.callButton)}</button></div>
<label class="ok"><input type="checkbox" name="record" value="1" required> ${esc(s.callRecord)}</label>
${call.error ? `<p class="err" role="alert">${esc(call.error === "consent" ? s.callNeedOk : call.error === "failed" ? s.callFailed : s.badPhone)}</p>` : ""}<small>${esc(s.callOnly)}</small>
</form>
<p>${pick}</p>`;
  return `<!DOCTYPE html>
<html lang="${langTag(lang)}">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<meta name="robots" content="noindex" />
<title>${esc(s.thanksTitle)} · OpenPolsia</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>
:root{--paper:#f7f5ef;--ink:#14130f;--muted:#6b6a62;--forest:#2f5d46}
@media (prefers-color-scheme:dark){:root{--paper:#10120f;--ink:#ecebe5;--muted:#9a9a92;--forest:#8fc3a5}}
*{margin:0;padding:0;box-sizing:border-box}
body{background:var(--paper);color:var(--ink);font-family:Georgia,'Times New Roman',serif;min-height:100vh;display:grid;place-items:center;padding:28px}
main{max-width:34em}
h1{font-size:clamp(30px,5vw,46px);line-height:1.15;letter-spacing:-1px}
p{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:18px;line-height:1.55;color:var(--muted);margin-top:16px}
a{color:var(--forest);text-underline-offset:3px}
.call{margin-top:28px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif}
.call label{display:block;font-size:18px;color:var(--ink);margin-bottom:10px}
.call .row{display:flex;gap:8px}
.call input{flex:1;min-width:0;font:inherit;font-size:17px;color:var(--ink);background:transparent;border:1px solid var(--muted);border-radius:999px;padding:12px 18px}
.call button{font:inherit;font-weight:700;color:var(--paper);background:var(--ink);border:0;border-radius:999px;padding:0 20px;cursor:pointer;white-space:nowrap}
.call small{display:block;font-size:13px;color:var(--muted);margin-top:8px}
.call .ok{display:flex;gap:8px;align-items:flex-start;font-size:15px;color:var(--muted);margin:12px 0 0}
.call .ok input{flex:none;margin-top:4px;width:16px;height:16px;padding:0;accent-color:var(--forest)}
.err{color:#b3261e;font-size:15px;margin-top:8px}
.got{color:var(--ink)}
</style>
</head>
<body>
<main>
<h1>${esc(s.thanksTitle)}</h1>
<p>${esc(s.thanks)}</p>
<p>${esc(s.thanksIdea)}</p>
${callBlock}
<p><a href="${landingPath(lang)}">${esc(s.home)}</a></p>
</main>
</body>
</html>`;
}

/** The landing page as it is served, in the host's brand. One address (/)
 *  can answer in more than one language, so no shared cache keeps it. A
 *  page of one language (/nl) also saves that choice, for /start. */
export function landingServer(page: string): (request: Request, url: URL, lang: Lang, form?: LandingForm) => Response {
  const pages = new Map<Lang, string>();
  return (request, url, lang, form) => {
    if (form) return new Response(sitePage(landingHTML(page, lang, form), brandOfHost(url.hostname), landingPath(lang)), { status: 400, headers: { "Content-Type": "text/html;charset=utf-8", "Content-Language": langTag(lang), "Cache-Control": "no-store" } });
    if (!pages.has(lang)) pages.set(lang, landingHTML(page, lang));
    const headers = new Headers({ "Content-Type": "text/html;charset=utf-8", "Content-Language": langTag(lang), "Cache-Control": "private, no-cache", Vary: "Accept, Accept-Language, Cookie" });
    if (lang !== DEFAULT_LANG && url.pathname === landingPath(lang) && chosenLang(request) !== lang) headers.append("Set-Cookie", langCookie(lang, url));
    // Its addresses for search engines on SEO_HOME (site-seo.ts), also at /mcp?ref=...
    return new Response(sitePage(pages.get(lang)!, brandOfHost(url.hostname), landingPath(lang)), { headers });
  };
}
