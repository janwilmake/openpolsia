// The domain page of one app: /dashboard/:slug/domain?app=<name> (owner and
// admins, see domainPage in domain-routes.ts). The whole own-domain setup
// lives here: enter the domain, the short steps, Connect with Cloudflare,
// the preview address, share and remove (the panels of domain-panel.ts,
// which keep checking while the page is open). The dashboard's look
// (account-pages.ts DASHBOARD_CSS): a card per address with its status, the
// next step and its actions; on a phone nothing scrolls sideways (the
// record table stacks). The app card on the dashboard only has one line per
// domain and a "Settings" link to this page.

import { escapeHtml } from "../../../platform/types";
import { companyPath } from "../../../platform/company-path";
import { DEFAULT_BRAND, brandTemplate, brandText, type Brand } from "../../../platform/brand";
import { catchallPanelHTML, domainPanelHTML, wildcardPanelHTML, DOMAIN_PANEL_CSS, DOMAIN_PANEL_SCRIPT, type CatchallRowView } from "./domain-panel";
import { MAIL_PANEL_CSS, MAIL_PANEL_SCRIPT } from "../../email/pages/mail-panel";
import { accountNav } from "../../../platform/pages/account-nav";
import { DASHBOARD_CSS } from "../../../platform/pages/account-pages";
import { siteFooter } from "../../../platform/pages/site-chrome";

export interface DomainPageInput {
  company: { id: string; name: string; slug: string };
  app: string;
  cloudflare: boolean;
  /** DomainStatus (domain-setup.ts) as stored, or null; the panels fetch a fresh one */
  production: unknown;
  preview: unknown;
  /** The app's other addresses (each serves it too; the panels show the main ones) */
  others?: { hostname: string; env: string; live: boolean }[];
  showPreview: boolean;
  /** The "Email from hello@yourdomain" section (website page only), or null */
  mail?: string | null;
  /** "*" of the company's domains (WildcardStatus, domain-wildcard.ts) */
  wildcards?: unknown[];
  /** Domains of this app without "*" (one tick adds it) */
  wildcardOffer?: string[];
  /** The company's domains bought or moved here and their catch-all (domain-catchall.ts) */
  catchall?: CatchallRowView[];
  /** Domains bought here: when each renews or ends (on its catch-all row) */
  registered?: { domain: string; ends: string | null; renews: boolean }[];
  /** Email on the domain can be ticked with a new address (website, none set up yet) */
  emailTick?: boolean;
  /** The host's (brand.ts): the page's own text only, never the company's data */
  brand?: Brand;
  /** The signed-in founder's, in the menu (account-nav.ts) */
  email?: string;
  /** ... and their name, the menu's item */
  name?: string | null;
  /** the founder's Google picture, for the menu */
  image?: string | null;
  /** What waits on /approvals (the menu) */
  approvals: number;
}

const e = (v: unknown) => escapeHtml(String(v == null ? "" : v));

/** The panels' variables in the dashboard's tokens (light and dark follow) */
const PAGE_CSS = `
:root{--fg:var(--ink);--bg:var(--paper);--line:var(--rule);--line-soft:var(--rule);--ok:var(--forest);--bad:var(--red);--warn:rgba(183,121,31,.09);--warn-line:var(--amber)}
.card{padding:14px 20px 16px}
.card h2{margin:0 0 8px}
.card h2 span{text-transform:none;letter-spacing:0;font-weight:400}
.ai{margin:-10px 0 18px}
.ai q{color:var(--ink)}
@media (max-width:640px){.card{padding:12px 14px 14px}.ai{margin-top:-8px}}
`;

export function domainPageHTML(i: DomainPageInput): string {
  const main = i.app === "site";
  const base = { companyId: i.company.id, app: i.app, cloudflare: i.cloudflare, here: (i.catchall || []).map((r) => r.zone) };
  const dashboard = companyPath(i.company);
  const brand = i.brand || DEFAULT_BRAND;
  const t = brandTemplate(brand);
  const card = (title: string, body: string, id = "") => `<div class="card"${id ? ` id="${id}"` : ""}><h2>${title}</h2>${body}</div>`;
  const ends = new Map((i.registered || []).map((r) => [r.domain, r.ends ? `${r.renews ? "renews" : "ends"} ${r.ends}` : ""]));
  const others = (i.others || [])
    .map(
      (o) =>
        `<li><span class="name">${o.live ? `<a href="https://${e(o.hostname)}" target="_blank" rel="noopener">${e(o.hostname)}</a>` : e(o.hostname)}</span><span class="end">${o.env === "preview" ? "preview " : ""}<span class="pill${o.live ? "" : " off"}">${o.live ? "Live" : "Setting up"}</span></span></li>`
    )
    .join("");
  return t`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex, nofollow" />
  <title>Domains — ${e(main ? "Website" : i.app)} — ${e(i.company.name)} — Open Polsia</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <style>${DASHBOARD_CSS}${PAGE_CSS}${DOMAIN_PANEL_CSS}${i.mail ? MAIL_PANEL_CSS : ""}</style>
</head>
<body>
${accountNav({ current: "companies", email: i.email, me: { name: i.name ?? null, image: i.image ?? null }, brand, approvals: i.approvals })}
<main class="wrap">
<p class="crumb"><a href="/dashboard">Companies</a> / <a href="${e(dashboard)}">${e(i.company.name)}</a> /</p>
<div class="head"><h1>${e(main ? "Website" : i.app)}<small>domains</small></h1></div>
<p class="hint ai">Or ask your AI: <q>Put ${e(main ? "my website" : i.app)} on mybusiness.com</q></p>
${card("Address", domainPanelHTML({ ...base, env: "production", status: i.production, ticks: ["bare", "www", "preview", ...(i.emailTick ? ["email"] : []), "wildcard"] }))}
${others ? card("Other addresses", `<ul class="rows">${others}</ul>`) : ""}
${i.showPreview ? card("Preview address <span>(optional)</span>", domainPanelHTML({ ...base, env: "preview", status: i.preview })) : ""}
${(i.wildcards || []).length || (i.wildcardOffer || []).length ? card("Subdomains", wildcardPanelHTML({ ...base, status: i.wildcards || [], offer: i.wildcardOffer || [] })) : ""}
${
  (i.catchall || []).length
    ? card("All subdomains <span>(one level)</span>", catchallPanelHTML({ companyId: i.company.id, app: i.app, rows: (i.catchall || []).map((r) => (ends.get(r.zone) ? { ...r, renews: ends.get(r.zone) } : r)) }))
    : ""
}
${i.mail ? card("Email from hello@yourdomain", i.mail) : ""}
</main>
${siteFooter(brand)}
<script>${brandText(DOMAIN_PANEL_SCRIPT, brand)}</script>${i.mail ? `
<script>${MAIL_PANEL_SCRIPT}</script>` : ""}
</body>
</html>`;
}
