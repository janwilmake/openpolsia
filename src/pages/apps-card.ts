// The Apps column of the dashboard: one card per app, the website (the main
// app "site") first. Each card has the app's address, whether it is live,
// its version (and Roll back), one line per own domain (live and preview:
// hostname, status pill, "Configure", which opens the domain page,
// domain-page.ts; without one an "Add your own domain" link), and its
// analytics panel (.app-analytics[data-app], see analytics-panel.ts: the
// browser loads the numbers into it with mountAnalyticsPanels).
//
// appsColumnHTML renders it on the server; APPS_SCRIPT holds the same
// renderer for the browser (renderAppsColumn, used by refreshDashboard) plus
// the handlers, and appsPollDomains (domains that aren't live yet are
// re-checked every minute, and only their line is repainted). Keep the two
// renderers in sync: they must give the same HTML for the same input
// (scripts/check-dashboard.mjs).
import { escapeHtml } from "../types";
import { analyticsPanelHost, ANALYTICS_PANEL_CSS, ANALYTICS_PANEL_SCRIPT } from "./analytics-panel";

export const MAIN_APP = "site";

/** Everything the column needs. `domains` are DomainSummary objects
 *  (domain-setup.ts: app, env, hostname, live, badge, problem). */
export interface AppsColumnInput {
  apps: any[];
  site: any;
  signups: Record<string, { total: number; recent: { email: string; created_at: string }[] }>;
  domains: any[];
  companyId: string;
  /** "Connect with Cloudflare" may be shown (domain-cloudflare.ts) */
  cloudflare: boolean;
  slug: string;
  protocol: string;
  baseDomain: string;
  /** Own domains allowed (active company of a subscriber) */
  eligible: boolean;
  inactive: boolean;
  subscribed: boolean;
}

const e = (v: unknown) => escapeHtml(String(v == null ? "" : v));

function hostOf(i: AppsColumnInput, name: string, previewToken: string | null): string {
  if (name === MAIN_APP && !previewToken) return i.slug + "." + i.baseDomain;
  return name + (previewToken ? "--preview-" + previewToken : "") + "--" + i.slug + "." + i.baseDomain;
}

function localTime(iso: string): string {
  return `<span class="local-time" data-at="${e(iso)}">${e(String(iso).slice(0, 16).replace("T", " "))} UTC</span>`;
}

const PILLS: Record<string, [string, string]> = { live: ["completed", "Live"], setting_up: ["in_progress", "Setting up"], action: ["action", "Needs action"] };

/** The app's own domains, one line each (hostname, pill, Configure); the
 *  whole setup is on the domain page (domain-page.ts). Without a domain one
 *  "Add your own domain" link (the app, or the website placeholder, when
 *  the plan allows it). Same rules as the browser's appsDomains(). */
function domainsHTML(i: AppsColumnInput, app: any, exists: boolean, main: boolean): string {
  const name = String(app.name);
  const find = (env: string) => (i.domains || []).find((x) => x && x.app === name && x.env === env) || null;
  const page = `/dashboard/${encodeURIComponent(i.companyId)}/domain?app=${encodeURIComponent(name)}`;
  const line = (d: any, label: string) => {
    const pill = PILLS[d.badge] || PILLS[d.live ? "live" : "action"];
    const host = d.live
      ? `<a href="https://${e(d.hostname)}" target="_blank" rel="noopener" class="app-link app-domain-host">${e(d.hostname)}</a>`
      : `<span class="app-domain-host">${e(d.hostname)}</span>`;
    return `<div class="app-row app-domain">${label}${host}<span class="badge badge-${pill[0]}">${pill[1]}</span><a href="${e(page)}" class="app-link app-action">Configure</a></div>`
      + (d.problem ? `<div class="item-meta app-domain-problem">${e(String(d.problem).slice(0, 140))}</div>` : "");
  };
  const production = find("production");
  const preview = find("preview");
  let html = "";
  if (production) html += line(production, "");
  else if (exists || main) {
    if (i.eligible) html += `<div class="app-row"><a href="${e(page)}" class="app-link">Add your own domain</a></div>`;
    else if (main) html += `<div class="item-meta">${i.inactive ? "Own domain: once this company is active." : 'Own domain: on the Company plan. <a href="/pricing" style="color:inherit">See pricing</a>'}</div>`;
  }
  if (preview) html += line(preview, `<span class="item-meta app-inline">Preview</span>`);
  return html ? `<div class="section-item app-domains" data-app="${e(name)}">${html}</div>` : "";
}

function signupsHTML(i: AppsColumnInput, app: any): string {
  const s = (i.signups || {})[String(app.name)];
  if (s && s.recent && s.recent.length) {
    return `<div class="section-item app-signups"><div class="item-meta">Sign-ups: ${e(s.total)}</div>${s.recent
      .map((l) => `<div class="app-row app-signup"><span class="app-signup-email">${e(l.email)}</span><span class="item-meta app-inline">${e(String(l.created_at).slice(5, 10))}</span></div>`)
      .join("")}</div>`;
  }
  if (String(app.name) !== MAIN_APP) return "";
  const text = app.database
    ? "No sign-ups yet. Share your website to get the first ones."
    : i.subscribed
      ? "This website doesn't save sign-ups yet. Ask in the chat to add a sign-up form."
      : "Sign-up forms that save sign-ups come with the Company plan.";
  return `<div class="section-item app-muted">${text}</div>`;
}

/** A private tool app of the AI (tool-<what>, never put live): a quiet
 *  card, folded, without address, domains or analytics. */
function toolCard(a: any, attrs: string): string {
  const error = a.lastError && a.lastError.message
    ? `<div class="item-meta app-error">Last error: ${e(String(a.lastError.message).split("\n")[0].slice(0, 120))}</div>`
    : "";
  return `<details class="section app-card app-tool"${attrs}><summary class="app-tool-name">${e(a.name)} <span class="item-meta app-inline">Tool</span></summary>`
    + `<div class="section-item app-muted">A private tool the AI uses to work on files. It isn't on your website.</div>${error}</details>`;
}

function appCard(i: AppsColumnInput, a: any): string {
  const name = String(a.name);
  const main = name === MAIN_APP;
  const attrs = ` data-app="${e(name)}"`;
  if (/^tool-/.test(name) && a.kind && !a.production) return toolCard(a, attrs);
  const exists = !!a.kind;
  const title = main ? `Website <span class="item-meta app-inline">${e(name)}</span>` : `${e(name)} <span class="item-meta app-inline">${e(a.kind === "static" ? "static app" : a.database ? "app with database" : "app")}</span>`;
  const host = hostOf(i, name, null);
  const address = a.production || main
    ? `<a href="${e(i.protocol + "://" + host)}" target="_blank" rel="noopener" class="item-link app-address">${e(host)}</a>`
    : "";
  const badge = a.disabled
    ? `<span class="badge badge-failed">Turned off</span>`
    : a.production
      ? `<span class="badge badge-completed">Live</span>`
      : `<span class="badge badge-todo">Not live yet</span>`;
  let status = badge;
  if (a.production) status += `<span class="item-meta app-inline">Version ${localTime(a.production.created_at)}</span>`;
  if (a.canRollback) status += `<button type="button" class="link-btn app-action"${attrs} onclick="appRollback(this)">Roll back</button>`;
  if (a.preview && a.previewToken) {
    status += `<a href="${e(i.protocol + "://" + hostOf(i, name, String(a.previewToken)))}" target="_blank" rel="noopener" class="app-link">${a.previewAhead && a.production ? "Preview (newer)" : "Preview"}</a>`;
  }
  const error = a.lastError && a.lastError.message
    ? `<div class="item-meta app-error">Last error: ${e(String(a.lastError.message).split("\n")[0].slice(0, 120))}</div>`
    : "";
  const notYet = !exists ? `<div class="item-meta">The AI builds your website and puts it here.</div>` : "";
  const domains = domainsHTML(i, a, exists, main);
  // Its numbers (the website's also before it exists: its earlier visits)
  const analytics = exists || main
    ? `<div class="section-item app-analytics"${attrs}>${analyticsPanelHost(name)}</div>`
    : `<div class="app-analytics"${attrs}></div>`;
  return `<div class="section app-card${main ? " app-main" : ""}"${attrs}><h3>${title}</h3>`
    + (address ? `<div class="section-item">${address}</div>` : "")
    + `<div class="section-item"><div class="app-row">${status}</div>${error}${notYet}</div>`
    + domains
    + analytics
    + signupsHTML(i, a)
    + `</div>`;
}

/** The apps part of the column (#apps-cards): the website first, always
 *  (a placeholder until it exists), then the other apps. */
export function appsColumnHTML(i: AppsColumnInput): string {
  const apps = (i.apps || []).slice();
  const main = apps.find((a) => a && a.name === MAIN_APP) || { name: MAIN_APP, main: true };
  const others = apps.filter((a) => a && a.name !== MAIN_APP);
  return `<div id="apps-cards">${[main, ...others].map((a) => appCard(i, a)).join("")}</div>`;
}

export const APPS_CSS = `
    .apps-col .section-item { font-size: 14px; padding: 8px 0; }
    .app-card h3 { justify-content: flex-start; gap: 8px; }
    .app-row { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; font-size: 13px; }
    .app-row + .app-row { margin-top: 4px; }
    .app-inline { display: inline; margin-top: 0; }
    .app-link { color: inherit; font-size: 13px; }
    .app-address { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .app-action { font-size: 12px; color: var(--muted); }
    .app-help { line-height: 1.5; }
    .app-help code { word-break: break-all; }
    .app-error { color: #c0392b; }
    .app-muted { color: #999; }
    .app-signup { justify-content: space-between; flex-wrap: nowrap; font-size: 12px; }
    .app-signup-email { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .app-tool { padding-top: 8px; padding-bottom: 8px; }
    .app-tool-name { cursor: pointer; font-size: 13px; color: var(--muted); }
    .app-domain { flex-wrap: nowrap; min-width: 0; }
    .app-domain-host { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
    .app-domain .badge, .app-domain .app-action { flex: none; }
    .app-domain-problem { color: #8a6100; margin-top: 2px; }
    .badge-action { background: #fff3cd; color: #7a5a00; }
    @media (prefers-color-scheme: dark) { .app-domain-problem { color: #e0b252; } }
` + ANALYTICS_PANEL_CSS;

/** Browser version of appsColumnHTML (ES5), plus the handlers of the Apps
 *  column and the analytics panel. Uses COMPANY_ID, paintLocalTimes() and
 *  refreshDashboard() of the dashboard. APPS_STATE holds the last data. */
export const APPS_SCRIPT = ANALYTICS_PANEL_SCRIPT + String.raw`
    var APPS_MAIN = 'site';
    function appsEsc(v) {
      return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }
    function appsHost(i, name, token) {
      if (name === APPS_MAIN && !token) return i.slug + '.' + i.baseDomain;
      return name + (token ? '--preview-' + token : '') + '--' + i.slug + '.' + i.baseDomain;
    }
    function appsLocalTime(iso) {
      return '<span class="local-time" data-at="' + appsEsc(iso) + '">' + appsEsc(String(iso).slice(0, 16).replace('T', ' ')) + ' UTC</span>';
    }
    var APPS_PILLS = { live: ['completed', 'Live'], setting_up: ['in_progress', 'Setting up'], action: ['action', 'Needs action'] };
    function appsDomains(i, app, exists, main) {
      var e = appsEsc, name = String(app.name), production = null, preview = null;
      (i.domains || []).forEach(function(x) {
        if (x && x.app === name && x.env === 'production' && !production) production = x;
        if (x && x.app === name && x.env === 'preview' && !preview) preview = x;
      });
      var page = '/dashboard/' + encodeURIComponent(i.companyId) + '/domain?app=' + encodeURIComponent(name);
      var line = function(d, label) {
        var pill = APPS_PILLS[d.badge] || APPS_PILLS[d.live ? 'live' : 'action'];
        var host = d.live
          ? '<a href="https://' + e(d.hostname) + '" target="_blank" rel="noopener" class="app-link app-domain-host">' + e(d.hostname) + '</a>'
          : '<span class="app-domain-host">' + e(d.hostname) + '</span>';
        return '<div class="app-row app-domain">' + label + host + '<span class="badge badge-' + pill[0] + '">' + pill[1] + '</span><a href="' + e(page) + '" class="app-link app-action">Configure</a></div>'
          + (d.problem ? '<div class="item-meta app-domain-problem">' + e(String(d.problem).slice(0, 140)) + '</div>' : '');
      };
      var html = '';
      if (production) html += line(production, '');
      else if (exists || main) {
        if (i.eligible) html += '<div class="app-row"><a href="' + e(page) + '" class="app-link">Add your own domain</a></div>';
        else if (main) html += '<div class="item-meta">' + (i.inactive ? 'Own domain: once this company is active.' : 'Own domain: on the Company plan. <a href="/pricing" style="color:inherit">See pricing</a>') + '</div>';
      }
      if (preview) html += line(preview, '<span class="item-meta app-inline">Preview</span>');
      return html ? '<div class="section-item app-domains" data-app="' + e(name) + '">' + html + '</div>' : '';
    }
    function appsSignups(i, app) {
      var e = appsEsc, s = (i.signups || {})[String(app.name)];
      if (s && s.recent && s.recent.length) {
        return '<div class="section-item app-signups"><div class="item-meta">Sign-ups: ' + e(s.total) + '</div>' + s.recent.map(function(l) {
          return '<div class="app-row app-signup"><span class="app-signup-email">' + e(l.email) + '</span><span class="item-meta app-inline">' + e(String(l.created_at).slice(5, 10)) + '</span></div>';
        }).join('') + '</div>';
      }
      if (String(app.name) !== APPS_MAIN) return '';
      var text = app.database
        ? 'No sign-ups yet. Share your website to get the first ones.'
        : i.subscribed
          ? 'This website doesn\'t save sign-ups yet. Ask in the chat to add a sign-up form.'
          : 'Sign-up forms that save sign-ups come with the Company plan.';
      return '<div class="section-item app-muted">' + text + '</div>';
    }
    function appsToolCard(a, attrs) {
      var e = appsEsc;
      var error = a.lastError && a.lastError.message
        ? '<div class="item-meta app-error">Last error: ' + e(String(a.lastError.message).split('\n')[0].slice(0, 120)) + '</div>'
        : '';
      return '<details class="section app-card app-tool"' + attrs + '><summary class="app-tool-name">' + e(a.name) + ' <span class="item-meta app-inline">Tool</span></summary>'
        + '<div class="section-item app-muted">A private tool the AI uses to work on files. It isn\'t on your website.</div>' + error + '</details>';
    }
    function appsCard(i, a) {
      var e = appsEsc, name = String(a.name), main = name === APPS_MAIN;
      var attrs = ' data-app="' + e(name) + '"';
      if (/^tool-/.test(name) && a.kind && !a.production) return appsToolCard(a, attrs);
      var exists = !!a.kind;
      var title = main ? 'Website <span class="item-meta app-inline">' + e(name) + '</span>' : e(name) + ' <span class="item-meta app-inline">' + e(a.kind === 'static' ? 'static app' : a.database ? 'app with database' : 'app') + '</span>';
      var host = appsHost(i, name, null);
      var address = a.production || main
        ? '<a href="' + e(i.protocol + '://' + host) + '" target="_blank" rel="noopener" class="item-link app-address">' + e(host) + '</a>'
        : '';
      var badge = a.disabled
        ? '<span class="badge badge-failed">Turned off</span>'
        : a.production
          ? '<span class="badge badge-completed">Live</span>'
          : '<span class="badge badge-todo">Not live yet</span>';
      var status = badge;
      if (a.production) status += '<span class="item-meta app-inline">Version ' + appsLocalTime(a.production.created_at) + '</span>';
      if (a.canRollback) status += '<button type="button" class="link-btn app-action"' + attrs + ' onclick="appRollback(this)">Roll back</button>';
      if (a.preview && a.previewToken) {
        status += '<a href="' + e(i.protocol + '://' + appsHost(i, name, String(a.previewToken))) + '" target="_blank" rel="noopener" class="app-link">' + (a.previewAhead && a.production ? 'Preview (newer)' : 'Preview') + '</a>';
      }
      var error = a.lastError && a.lastError.message
        ? '<div class="item-meta app-error">Last error: ' + e(String(a.lastError.message).split('\n')[0].slice(0, 120)) + '</div>'
        : '';
      var notYet = !exists ? '<div class="item-meta">The AI builds your website and puts it here.</div>' : '';
      var domains = appsDomains(i, a, exists, main);
      var analytics = exists || main
        ? '<div class="section-item app-analytics"' + attrs + '>' + anHost(name) + '</div>'
        : '<div class="app-analytics"' + attrs + '></div>';
      return '<div class="section app-card' + (main ? ' app-main' : '') + '"' + attrs + '><h3>' + title + '</h3>'
        + (address ? '<div class="section-item">' + address + '</div>' : '')
        + '<div class="section-item"><div class="app-row">' + status + '</div>' + error + notYet + '</div>'
        + domains
        + analytics
        + appsSignups(i, a)
        + '</div>';
    }
    function renderAppsColumn(i) {
      var apps = (i.apps || []).slice();
      var main = null;
      apps.forEach(function(a) { if (!main && a && a.name === APPS_MAIN) main = a; });
      if (!main) main = { name: APPS_MAIN, main: true };
      var others = apps.filter(function(a) { return a && a.name !== APPS_MAIN; });
      return '<div id="apps-cards">' + [main].concat(others).map(function(a) { return appsCard(i, a); }).join('') + '</div>';
    }

    // --- State and handlers (browser only) ---
    function appsInput() {
      var s = APPS_STATE;
      return { apps: s.apps, site: s.site, signups: s.signups, domains: s.domains, companyId: COMPANY_ID, slug: COMPANY_SLUG, protocol: PROTOCOL, baseDomain: BASE_DOMAIN, eligible: s.eligible, inactive: s.inactive, subscribed: s.subscribed, cloudflare: !!s.cloudflare };
    }
    function paintApps() {
      var box = document.getElementById('apps-cards');
      if (!box) return;
      box.outerHTML = renderAppsColumn(appsInput());
      var again = document.getElementById('apps-cards');
      if (!again) return;
      paintLocalTimes(again);
      mountAnalyticsPanels(again);
    }
    // Domains that aren't live yet: their status every minute (the status
    // route checks Cloudflare and DNS), and only their line is repainted
    var APPS_DOMAIN_TIMER = null;
    function appsRepaintDomains(name) {
      var i = appsInput(), app = null;
      (i.apps || []).forEach(function(a) { if (a && a.name === name && !app) app = a; });
      if (!app && name === APPS_MAIN) app = { name: APPS_MAIN, main: true };
      var cards = document.querySelectorAll('.app-card');
      for (var k = 0; k < cards.length; k++) {
        if (cards[k].getAttribute('data-app') !== name) continue;
        var box = cards[k].querySelector('.app-domains');
        if (app && box) box.outerHTML = appsDomains(i, app, !!app.kind, name === APPS_MAIN) || '<div class="app-domains"></div>';
      }
    }
    function appsPollDomains() {
      clearTimeout(APPS_DOMAIN_TIMER);
      APPS_DOMAIN_TIMER = setTimeout(function() {
        var list = (APPS_STATE && APPS_STATE.domains) || [];
        if (!document.hidden) list.filter(function(d) { return d && !d.live; }).slice(0, 4).forEach(function(d) {
          fetch('/api/company/' + encodeURIComponent(COMPANY_ID) + '/domains/' + encodeURIComponent(d.app) + '/' + (d.env === 'preview' ? 'preview' : 'production') + '/status', { credentials: 'include' })
            .then(function(r) { return r.json(); })
            .then(function(data) {
              if (!data || !('domain' in data) || !APPS_STATE) return;
              var x = data.domain;
              APPS_STATE.domains = (APPS_STATE.domains || []).filter(function(y) { return !(y && y.app === d.app && y.env === d.env); });
              if (x) APPS_STATE.domains.push({ app: x.app, env: x.env, hostname: x.hostname, live: x.live, badge: x.badge, problem: x.problem });
              appsRepaintDomains(d.app);
            })
            .catch(function() {});
        });
        appsPollDomains();
      }, 60000);
    }
    // Back from Connect with Cloudflare without a known app (the sign-in link
    // expired or was used): one short line above the apps, then a clean URL
    function appsCfNotice() {
      var q = new URLSearchParams(location.search);
      if (!q.get('domain_cf')) return;
      var box = document.getElementById('apps-cards');
      if (box) {
        var n = document.createElement('div');
        n.className = 'section-item app-domain-problem';
        n.textContent = 'Connect with Cloudflare did not finish: the sign-in expired or was already used. Click Configure next to your domain to try again. ';
        var ok = document.createElement('button');
        ok.type = 'button'; ok.className = 'link-btn'; ok.textContent = 'OK';
        ok.onclick = function() { n.remove(); };
        n.appendChild(ok);
        box.parentNode.insertBefore(n, box);
      }
      q.delete('domain_cf'); q.delete('app'); q.delete('env');
      var rest = q.toString();
      try { history.replaceState(null, '', location.pathname + (rest ? '?' + rest : '') + location.hash); } catch (x) {}
    }
    function appRollback(el) {
      var app = el.getAttribute('data-app');
      if (!confirm('Put the previous live version of ' + (app === APPS_MAIN ? 'your website' : app) + ' back? Visitors see it right away.')) return;
      el.disabled = true;
      fetch('/api/company/' + COMPANY_ID + '/app-rollback/' + encodeURIComponent(app), { method: 'POST', credentials: 'include' })
        .then(function(r) { return r.json().catch(function() { return {}; }); })
        .then(function(data) {
          if (data.error) { el.disabled = false; alert(data.error); return; }
          refreshDashboard();
        })
        .catch(function() { el.disabled = false; alert('Network error, please try again.'); });
    }
`;
