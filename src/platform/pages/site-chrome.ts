// The site's one header and one footer (24 Dec 2026): on the landing page,
// pricing and the other pages of public/ (by their markers, filled when the
// worker serves them: withSiteChrome), every page of the design kit
// (site-kit.ts page: guides, /for/*, alternatives, cofounder, blog, the info
// pages), and the pages with their own look (provenance, revenue, the
// domain pages, billing, the repos host). Signed-in pages keep their app
// menu (account-nav.ts) above the same footer.
//
// Written naming OpenPolsia; siteHeader and siteFooter brand it for the host
// (brandText), so a page that brands itself later passes DEFAULT_BRAND. Its
// own class names (sh-, sf-) and colours (--sc-), light or dark with the
// system, so it sits the same on every page. No script: the menu folds into
// a <details> on a phone. scripts/site-chrome-check.mjs checks that no page
// has a header or footer of its own and that every footer is this one.

import { DEFAULT_BRAND, brandText, type Brand } from "../brand";
import { DEFAULT_LANG, stringsOf, type Lang } from "../strings";
import { CAPABILITIES } from "./capabilities";

/** The "open box" mark */
export const MARK =
  '<svg class="mark" aria-hidden="true" viewBox="0 0 100 100" fill="none" stroke="currentColor" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"><path d="M62 10 H22 Q10 10 10 22 V78 Q10 90 22 90 H78 Q90 90 90 78 V38"/><path d="M76 10 H90 V24"/><circle cx="37" cy="45" r="7" fill="currentColor" stroke="none"/><circle cx="63" cy="45" r="7" fill="currentColor" stroke="none"/><path d="M36 64 Q50 74 64 64"/></svg>';
export const ONE_LINER = "The company MCP: your AI starts and runs a company with you.";

/** Where a static page of public/ gets the site's header and footer:
 *  filled when the worker serves it (withSiteChrome) */
export const SITE_HEADER_MARKER = "<!--site:header-->";
export const SITE_FOOTER_MARKER = "<!--site:footer-->";

/** The header's links, in this order (labels: strings/ landing) */
export const HEADER_LINKS = [
  { path: "/for/teams", label: "forTeams" },
  { path: "/for/ai-agencies", label: "forAgencies" },
  { path: "/pricing", label: "pricing" },
  { path: "/docs", label: "docs" }
] as const;
/** Sign in: the home page's window opens on it (join.ts data-sign-in), elsewhere /sign-in, counted as its way in */
export const SIGN_IN_HREF = "/sign-in?way=nav-signin";

/** The footer's sections, in this order (the check compares every page's) */
export const FOOTER_SECTIONS = ["Who it's for", "Your AI", "What it does", "OpenPolsia"] as const;
const FOOTER_LINKS: Record<(typeof FOOTER_SECTIONS)[number], () => { path: string; name: string }[]> = {
  "Who it's for": () => [
    { path: "/for/teams", name: "For teams" },
    { path: "/for/ai-agencies", name: "For AI agencies" }
  ],
  // The AIs we want people to use; /agents links every client page
  "Your AI": () => [
    { path: "/claude", name: "Claude" },
    { path: "/grok-bot", name: "Grok Bot" },
    { path: "/agents", name: "All AIs →" }
  ],
  "What it does": () => CAPABILITIES.map((c) => ({ path: c.path, name: c.name })),
  OpenPolsia: () => [
    { path: "/pricing", name: "Pricing" },
    { path: "/help", name: "Help" },
    { path: "/docs", name: "Docs" },
    { path: "/blog", name: "Blog" },
    { path: "/alternatives", name: "Alternatives" },
    { path: "/capabilities", name: "Compared" },
    { path: "/cloudflare", name: "From Cloudflare" },
    { path: "/works-with", name: "Works with" },
    { path: "/llms.txt", name: "llms.txt" },
    { path: "/terms", name: "Terms" },
    { path: "/privacy", name: "Privacy" },
    { path: "/security", name: "Security" },
    { path: "/status", name: "Status" },
    { path: "/report", name: "Report content" }
  ]
};

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const GH_ICON =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg>';

/** The GitHub pill's star count (github-stars.ts asks GitHub, kept an
 *  hour); without script, or when GitHub doesn't answer, the pill alone */
const STARS_SCRIPT = `(function () {
  var el = document.getElementById("gh-stars");
  if (!el) return;
  fetch("/api/github-stars").then(function (r) { return r.json(); }).then(function (d) {
    if (typeof d.stars !== "number") { el.remove(); return; }
    el.textContent = "\\u2605 " + (d.stars > 999 ? (d.stars / 1000).toFixed(1).replace(/\\.0$/, "") + "k" : d.stars);
    el.style.visibility = "visible";
  }).catch(function () { el.remove(); });
})();`;

const MENU_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg>';

export interface SiteHeaderOptions {
  /** The page's language (the landing page's): the labels in it */
  lang?: Lang;
  /** The page it is on: its link marked */
  path?: string;
  /** Known to be signed in: Dashboard instead of Sign in */
  signedIn?: boolean;
  /** Links to the brand's site from another host (the repos host): its origin */
  origin?: string;
  /** Next to Sign in (the landing page's language menu) */
  extra?: string;
  /** On a page that is light only: light in dark mode too */
  light?: boolean;
  /** The footer's last line: who runs the site (the home page: landing.ts runBy) */
  by?: string;
}

/** The site's header: the brand to /, For teams, For AI agencies, Pricing,
 *  Docs, and at the right Sign in (or Dashboard). On a phone the four links
 *  fold into a menu. */
export function siteHeader(brand: Brand = DEFAULT_BRAND, o: SiteHeaderOptions = {}): string {
  const s = stringsOf(o.lang || DEFAULT_LANG).landing;
  const at = o.origin || "";
  const link = (l: (typeof HEADER_LINKS)[number]) => `<a class="sh-l" href="${at}${l.path}"${l.path === o.path ? ' aria-current="page"' : ""}>${esc(s[l.label])}</a>`;
  const links = HEADER_LINKS.map(link).join("");
  const cta = o.signedIn ? `<a class="sh-cta" href="${at}/dashboard">${esc(s.dashboard)}</a>` : `<a class="sh-cta" href="${at}${SIGN_IN_HREF}" data-sign-in>${esc(s.signIn)}</a>`;
  return brandText(
    `<header class="sh${o.light ? " sc-light" : ""}"><div class="sh-in"><a class="sh-brand" href="${at}/">${MARK}Open Polsia</a><nav class="sh-links" aria-label="${esc(s.menu)}">${links}</nav><div class="sh-end">${o.extra || ""}${cta}<details class="sh-more"><summary aria-label="${esc(s.menu)}">${MENU_ICON}</summary><nav aria-label="${esc(s.menu)}">${links}</nav></details></div></div></header>`,
    brand
  );
}

/** The site's footer: Who it's for, Your AI, What it does, the brand's
 *  pages, then the brand line. English on every page. */
export function siteFooter(brand: Brand = DEFAULT_BRAND, o: Pick<SiteHeaderOptions, "origin" | "light" | "by"> & { /** false: a page whose CSP allows no inline script (the pill shows no count) */ script?: boolean } = {}): string {
  const at = o.origin || "";
  const pill = `<a class="sf-gh" href="${esc(brand.repo)}" target="_blank" rel="noopener" aria-label="Open Polsia on GitHub">${GH_ICON}<span>GitHub</span><span class="sf-stars" id="gh-stars">&#9733;</span></a>`;
  const col = (h: (typeof FOOTER_SECTIONS)[number]) =>
    `<div><h4>${h}</h4><ul>${FOOTER_LINKS[h]()
      .map((l) => `<li><a href="${at}${l.path}">${l.name}</a></li>`)
      .join("")}</ul></div>`;
  return brandText(
    `<footer class="sf${o.light ? " sc-light" : ""}"><div class="sf-in">
    <div class="sf-grid">${FOOTER_SECTIONS.map(col).join("")}<div class="sf-brand"><a class="sf-logo" href="${at}/">${MARK}Open Polsia</a><p>${ONE_LINER}</p></div></div>
    <div class="sf-base"><span class="sf-open">Open source, <a href="${esc(brand.repo)}">AGPL-3.0 on GitHub</a>${pill}<span><a href="${at}/cofounder">We're looking for an AI agency as co-founder</a>.</span></span><a href="mailto:support@firmkit.ai">support@firmkit.ai</a></div>${o.by ? `
    <p class="sf-by" style="margin:16px 0 0;color:var(--sc-muted);font:13px/1.5 var(--sc-sans)">${esc(o.by)}</p>` : ""}
  </div></footer>${o.script === false ? "" : `<script>${STARS_SCRIPT}</script>`}`,
    brand
  );
}

/** The header's and footer's look: put it in the page's <style>. A page
 *  sets --site-w for the width of its own column (default 1160px). */
export const SITE_CHROME_CSS = `
.sh,.sf{--sc-ink:#14130f;--sc-muted:#6b6a62;--sc-forest:#2f5d46;--sc-rule:rgba(20,19,15,.14);--sc-paper:#f7f5ef;--sc-sans:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;--sc-serif:Georgia,'Times New Roman',serif;color:var(--sc-ink);font:15px/1.4 var(--sc-sans);text-align:left}
@media (prefers-color-scheme:dark){.sh:not(.sc-light),.sf:not(.sc-light){--sc-ink:#ecebe5;--sc-muted:#9a9a92;--sc-forest:#8fc3a5;--sc-rule:rgba(236,235,229,.16);--sc-paper:#10120f}}
.sh *,.sf *{box-sizing:border-box}
.sh-in,.sf-in{width:100%;max-width:var(--site-w,1160px);margin:0 auto;padding:0 max(28px,env(safe-area-inset-right,0px)) 0 max(28px,env(safe-area-inset-left,0px))}
.sh-in{display:flex;align-items:center;gap:36px;min-height:72px}
.sh a{text-decoration:none;color:inherit}
.sh-brand{display:flex;align-items:center;gap:10px;font:700 22px/1 var(--sc-serif);letter-spacing:-.3px;white-space:nowrap}
.sh .mark,.sf .mark{width:26px;height:26px;flex:none}
.sh-links{display:flex;align-items:center;gap:24px}
.sh a.sh-l{color:var(--sc-muted);white-space:nowrap}
.sh a.sh-l:hover,.sh a.sh-l[aria-current=page]{color:var(--sc-ink)}
.sh-end{display:flex;align-items:center;gap:14px;margin-left:auto}
.sh a.sh-cta{display:inline-flex;align-items:center;min-height:38px;padding:0 16px;border:1px solid var(--sc-rule);border-radius:999px;font-weight:600;white-space:nowrap}
.sh a.sh-cta:hover{border-color:var(--sc-muted)}
.sh :focus-visible{outline:2px solid var(--sc-forest);outline-offset:2px;border-radius:6px}
.sh-more{display:none;position:relative}
.sh-more summary{list-style:none;display:grid;place-items:center;width:40px;height:40px;border-radius:999px;cursor:pointer;color:var(--sc-ink)}
.sh-more summary::-webkit-details-marker{display:none}
.sh-more summary svg{width:22px;height:22px}
.sh-more[open] summary,.sh-more summary:hover{background:rgba(127,127,127,.12)}
.sh-more nav{position:absolute;right:0;top:calc(100% + 6px);z-index:30;display:grid;min-width:210px;padding:6px;border:1px solid var(--sc-rule);border-radius:12px;background:var(--sc-paper);box-shadow:0 10px 30px rgba(0,0,0,.14)}
.sh-more nav a.sh-l{display:block;padding:10px 12px;border-radius:8px;color:var(--sc-ink)}
.sh-more nav a.sh-l:hover{background:rgba(127,127,127,.12)}
@media (max-width:960px){.sh-links{display:none}.sh-more{display:block}.sh-in{min-height:64px}.sh-end{gap:8px}}
@media (max-width:480px){.sh-in,.sf-in{padding-left:max(20px,env(safe-area-inset-left,0px));padding-right:max(20px,env(safe-area-inset-right,0px))}}
@media (max-width:420px){.sh-brand{font-size:19px;gap:8px}.sh .mark{width:22px;height:22px}.sh a.sh-cta{padding:0 12px}}
.sf{margin-top:84px;border-top:1px solid var(--sc-rule);padding:48px 0 40px;font-size:14px}
.sf a{color:var(--sc-ink);text-decoration:none}
.sf-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:28px}
.sf h4{font:600 13px var(--sc-sans);color:var(--sc-muted);margin:0 0 10px;text-transform:uppercase;letter-spacing:.06em}
.sf ul{list-style:none;display:grid;gap:6px;margin:0;padding:0}
.sf li{padding:0;margin:0;font-size:inherit;line-height:inherit}
.sf li::before{content:none}
.sf-grid a{opacity:.85}
.sf-grid a:hover{opacity:1;text-decoration:underline}
.sf-brand{grid-column:1/-1;padding-top:8px}
.sf a.sf-logo{display:inline-flex;align-items:center;gap:10px;font:700 22px var(--sc-serif);letter-spacing:-.3px;opacity:1}
.sf-brand p{color:var(--sc-muted);margin:10px 0 0;max-width:24em}
.sf-base{display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap;color:var(--sc-muted);font-size:13px;margin-top:36px}
.sf-base a{color:var(--sc-muted);text-decoration:underline;text-underline-offset:2px}
.sf-open{display:flex;align-items:center;flex-wrap:wrap;gap:6px 10px}
.sf-base a.sf-gh{display:inline-flex;align-items:center;gap:7px;font-size:13px;line-height:1;padding:6px 11px;border:1px solid var(--sc-rule);border-radius:999px;color:var(--sc-ink);text-decoration:none}
.sf-base a.sf-gh:hover{border-color:var(--sc-muted)}
.sf-gh svg{width:15px;height:15px;fill:currentColor}
.sf-stars{min-width:5ch;padding-left:8px;border-left:1px solid var(--sc-rule);font-variant-numeric:tabular-nums;visibility:hidden}
@media (max-width:1020px){.sf-grid{grid-template-columns:1fr 1fr}}
`;

/** A static page of public/ with the markers: the header and footer there
 *  (written naming OpenPolsia: the page is branded as a whole later), their
 *  look in the head. header: the landing page's language and menu. */
export function withSiteChrome(html: string, header: SiteHeaderOptions = {}): string {
  if (!html.includes(SITE_HEADER_MARKER) && !html.includes(SITE_FOOTER_MARKER)) return html;
  return html
    .replace("</head>", `<style>${SITE_CHROME_CSS}</style>\n</head>`)
    .replace(SITE_HEADER_MARKER, () => siteHeader(DEFAULT_BRAND, header))
    .replace(SITE_FOOTER_MARKER, () => siteFooter(DEFAULT_BRAND, { by: header.by }));
}
