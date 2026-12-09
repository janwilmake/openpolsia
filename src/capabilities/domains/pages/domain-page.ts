// The domain page of one app: /dashboard/:id/domain?app=<name> (owner only,
// see domainPage in domain-routes.ts). The whole own-domain setup lives
// here: enter the domain, the short steps, Connect with Cloudflare, the
// preview address, share and remove (the panels of domain-panel.ts, which
// keep checking while the page is open). The app card on the dashboard only
// has one line per domain and a "Configure" link to this page.

import { escapeHtml } from "../../../platform/types";
import { DEFAULT_BRAND, brandTemplate, brandText, type Brand } from "../../../platform/brand";
import { catchallPanelHTML, domainPanelHTML, wildcardPanelHTML, DOMAIN_PANEL_CSS, DOMAIN_PANEL_SCRIPT, type CatchallRowView } from "./domain-panel";
import { MAIL_PANEL_CSS, MAIL_PANEL_SCRIPT } from "../../email/pages/mail-panel";
import { ACCOUNT_NAV_CSS, accountNav } from "../../../platform/pages/account-nav";

export interface DomainPageInput {
  company: { id: string; name: string };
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
  /** Email on the domain can be ticked with a new address (website, none set up yet) */
  emailTick?: boolean;
  /** The host's (brand.ts): the page's own text only, never the company's data */
  brand?: Brand;
  /** The signed-in founder's, in the menu (account-nav.ts) */
  email?: string;
}

const e = (v: unknown) => escapeHtml(String(v == null ? "" : v));

export function domainPageHTML(i: DomainPageInput): string {
  const main = i.app === "site";
  const what = main ? "your website" : `the app ${i.app}`;
  const base = { companyId: i.company.id, app: i.app, cloudflare: i.cloudflare };
  const dashboard = `/dashboard/${encodeURIComponent(i.company.id)}`;
  const brand = i.brand || DEFAULT_BRAND;
  const t = brandTemplate(brand);
  return t`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex, nofollow" />
  <title>Own domain — ${e(i.company.name)} — Open Polsia</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    :root {
      --bg: #fff; --fg: #111; --muted: #6b6b6b; --line: #ddd; --line-soft: #eee;
      --ok: #1e8449; --bad: #c0392b; --warn: #fff6e0; --warn-line: #e0b252;
      --pill-live-bg: #d4edda; --pill-live-fg: #155724; --pill-setup-bg: #cce5ff; --pill-setup-fg: #004085;
      --pill-action-bg: #fff3cd; --pill-action-fg: #7a5a00;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #121212; --fg: #e0e0e0; --muted: #9a9a9a; --line: #333; --line-soft: #262626;
        --ok: #58d68d; --bad: #f1948a; --warn: #2a2414; --warn-line: #8a6d2b;
        --pill-live-bg: #1d3b26; --pill-live-fg: #8fd6a3; --pill-setup-bg: #1a2d44; --pill-setup-fg: #9cc7f5;
        --pill-action-bg: #3a3014; --pill-action-fg: #f3d58a;
      }
    }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; color: var(--fg); background: var(--bg); }
    .back { display: inline-block; margin-bottom: 10px; font-size: 14px; color: var(--muted) !important; text-decoration: none; white-space: nowrap; }
    .back:hover { text-decoration: underline; }
    main { max-width: 720px; margin: 0 auto; padding: 24px 16px 64px; }
    .page-title { font-family: Georgia, 'Times New Roman', serif; font-size: 26px; font-weight: 700; margin-bottom: 4px; }
    .page-sub { color: var(--muted); font-size: 14px; margin-bottom: 20px; overflow-wrap: anywhere; }
    section { border-top: 1px solid var(--line); padding: 16px 0 20px; }
    section h2 { font-size: 13px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); margin-bottom: 10px; }
    section h2 span { text-transform: none; letter-spacing: 0; font-weight: normal; }
${DOMAIN_PANEL_CSS}
${i.mail ? MAIL_PANEL_CSS : ""}
${ACCOUNT_NAV_CSS}
  </style>
</head>
<body>
  ${accountNav({ current: "companies", email: i.email, brand })}
  <main>
    <a class="back" href="${e(dashboard)}">← ${e(i.company.name)}</a>
    <div class="page-title">Your own domain</div>
    <div class="page-sub">For ${e(what)} of ${e(i.company.name)}. Once the domain is live, its openpolsia.app address sends visitors there.</div>
    <section>
      <h2>Your address</h2>
      ${domainPanelHTML({ ...base, env: "production", status: i.production, ticks: ["bare", "www", "preview", ...(i.emailTick ? ["email"] : []), "wildcard"] })}
    </section>
    ${
      (i.others || []).length
        ? `<section>
      <h2>Other addresses</h2>
      <div class="domain-panel">${(i.others || [])
        .map(
          (o) =>
            `<div class="dp-head"><span class="dp-host">${e(o.hostname)}</span>${o.env === "preview" ? '<span class="dp-muted">preview</span>' : ""}<span class="dp-pill dp-pill-${o.live ? "live" : "setting_up"}">${o.live ? "Live" : "Setting up"}</span></div>`
        )
        .join("")}</div>
    </section>`
        : ""
    }
    ${
      (i.wildcards || []).length || (i.wildcardOffer || []).length
        ? `<section>
      <h2>Subdomains</h2>
      ${wildcardPanelHTML({ ...base, status: i.wildcards || [], offer: i.wildcardOffer || [] })}
    </section>`
        : ""
    }
    ${
      (i.catchall || []).length
        ? `<section>
      <h2>All subdomains <span>(one level)</span></h2>
      ${catchallPanelHTML({ companyId: i.company.id, app: i.app, rows: i.catchall || [] })}
    </section>`
        : ""
    }
    ${
      i.showPreview
        ? `<section>
      <h2>Preview address <span>(optional)</span></h2>
      ${domainPanelHTML({ ...base, env: "preview", status: i.preview })}
    </section>`
        : ""
    }
    ${i.mail ? `<section>
      <h2>Email from hello@yourdomain</h2>
      ${i.mail}
    </section>` : ""}
  </main>
  <script>${brandText(DOMAIN_PANEL_SCRIPT, brand)}</script>${i.mail ? `
  <script>${MAIL_PANEL_SCRIPT}</script>` : ""}
</body>
</html>`;
}
