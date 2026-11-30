// The Apps column of the dashboard: one card per app, the website (the main
// app "site") first. Each card has the app's address, whether it is live,
// its version (and Roll back), its own-domain rows (live and preview), and a
// slot for its numbers (.app-analytics[data-app]): for the website the
// 7-day visitors, page views and sign-ups, for other apps empty until
// per-app analytics fill it.
//
// appsColumnHTML renders it on the server; APPS_SCRIPT holds the same
// renderer for the browser (renderAppsColumn, used by refreshDashboard and
// after domain actions) plus the handlers. Keep the two in sync: they must
// give the same HTML for the same input (scripts/check-dashboard.mjs).
import { escapeHtml } from "../types";

export const MAIN_APP = "site";

/** Everything the column needs. `ui` holds the browser-only state of the
 *  domain rows (form open, busy, message) by "<app>:<env>"; the server
 *  always renders it empty. */
export interface AppsColumnInput {
  apps: any[];
  site: any;
  signups: Record<string, { total: number; recent: { email: string; created_at: string }[] }>;
  domains: any[];
  slug: string;
  protocol: string;
  baseDomain: string;
  /** Own domains allowed (active company of a subscriber) */
  eligible: boolean;
  inactive: boolean;
  subscribed: boolean;
  ui: Record<string, { formOpen?: boolean; busy?: boolean; msg?: string }>;
}

const e = (v: unknown) => escapeHtml(String(v == null ? "" : v));

function hostOf(i: AppsColumnInput, name: string, previewToken: string | null): string {
  if (name === MAIN_APP && !previewToken) return i.slug + "." + i.baseDomain;
  return name + (previewToken ? "--preview-" + previewToken : "") + "--" + i.slug + "." + i.baseDomain;
}

function localTime(iso: string): string {
  return `<span class="local-time" data-at="${e(iso)}">${e(String(iso).slice(0, 16).replace("T", " "))} UTC</span>`;
}

/** Status label and badge class of a custom domain (same as the browser's appDomainStatus). */
function domainStatus(d: any): { label: string; badge: string } {
  if (!d.verified) return { label: "Verify ownership", badge: "todo" };
  if (d.status === "active" && d.sslStatus === "active") return { label: "Active", badge: "completed" };
  if (d.status === "active") return { label: "SSL pending", badge: "in_progress" };
  if (!d.status || d.status === "pending") return { label: "Pending", badge: "todo" };
  return { label: String(d.status).replace(/_/g, " "), badge: "failed" };
}

function domainRow(i: AppsColumnInput, app: any, env: string): string {
  const name = String(app.name);
  const main = name === MAIN_APP;
  const d = (i.domains || []).find((x) => x && x.app === name && x.env === env) || null;
  const ui = (i.ui || {})[name + ":" + env] || {};
  const attrs = ` data-app="${e(name)}" data-env="${e(env)}"`;
  const msg = ui.msg ? `<div class="item-meta app-error">${e(ui.msg)}</div>` : "";
  if (d) {
    const st = domainStatus(d);
    const h = e(d.hostname);
    let html = `<div class="app-domain"${attrs}><div class="app-row"><span class="app-domain-name">${d.active ? `<a href="https://${h}" target="_blank" rel="noopener" class="app-link">${h}</a>` : h}</span>${env === "preview" ? `<span class="item-meta app-inline">preview</span>` : ""}<span class="badge badge-${e(st.badge)}">${e(st.label)}</span></div>`;
    if (!d.active) {
      html += `<div class="item-meta app-help">Add ${d.verified ? "this DNS record" : "these DNS records"} at your domain provider:</div>`;
      if (d.txtRequired) {
        html += `<div class="item-meta app-help">This domain was used on OpenPolsia before, so please confirm you own it:</div>`;
        html += `<div class="item-meta app-help">TXT <code>${e(d.txt && d.txt.name)}</code> = <code>${e(d.txt && d.txt.value)}</code></div>`;
      }
      html += `<div class="item-meta app-help">CNAME <code>${h}</code> &rarr; <code>${e((d.cname && d.cname.target) || "fallback.openpolsia.com")}</code></div>`;
      html += `<div class="item-meta app-help">A subdomain like www is easiest. For a root domain (without www) your DNS provider must support CNAME flattening or an ALIAS record. DNS changes can take up to an hour.</div>`;
      if (d.verified && d.status !== "active") html += `<div class="item-meta">Waiting for the CNAME record.</div>`;
      if (d.status === "active") html += `<div class="item-meta">DNS found. The certificate is being issued, usually within minutes.</div>`;
    }
    html += (d.errors || []).map((x: string) => `<div class="item-meta app-error">${e(x)}</div>`).join("");
    html += ui.busy
      ? `<div class="app-row"><span class="item-meta">Working...</span></div>`
      : `<div class="app-row"><button type="button" class="link-btn app-action"${attrs} onclick="appDomainCheck(this)">Check again</button><button type="button" class="link-btn app-action"${attrs} onclick="appDomainRemove(this)">Remove</button></div>`;
    return html + msg + `</div>`;
  }
  if (!i.eligible) {
    if (!main || env !== "production") return "";
    return `<div class="app-domain"${attrs}><div class="item-meta">${i.inactive ? "Use your own domain: available once this company is active." : `Use your own domain: available on the Company plan. <a href="/pricing" style="color:inherit">See pricing</a>`}</div></div>`;
  }
  if (env === "preview" && !app.preview) return "";
  if (ui.formOpen) {
    return `<div class="app-domain"${attrs}><div class="item-meta">${env === "preview" ? "A domain for the latest preview (never shown in search engines)" : "Use your own domain"}</div><div class="app-row"><input type="text" class="app-domain-input"${attrs} placeholder="${env === "preview" ? "preview.mybusiness.com" : "www.mybusiness.com"}" maxlength="253" autocomplete="off" spellcheck="false" onkeydown="if(event.key==='Enter')appDomainConnect(this)"><button type="button" class="billing-btn billing-btn-sm"${attrs} onclick="appDomainConnect(this)"${ui.busy ? " disabled" : ""}>${ui.busy ? "Connecting..." : "Connect"}</button></div><div class="item-meta">A subdomain like ${env === "preview" ? "preview" : "www"}.mybusiness.com is easiest. <button type="button" class="link-btn"${attrs} onclick="appDomainForm(this)">Cancel</button></div>${msg}</div>`;
  }
  return `<div class="app-domain"${attrs}><button type="button" class="link-btn app-action"${attrs} onclick="appDomainForm(this)">${env === "preview" ? "Preview on your own domain" : "Use your own domain"}</button>${msg}</div>`;
}

function statsHTML(site: any): string {
  const s = site || { visitors: 0, views: 0, signups: 0, referrers: [] };
  const stat = (n: unknown, l: string) => `<div class="app-stat"><div class="app-stat-n">${e(Number(n) || 0)}</div><div class="app-stat-l">${l}</div></div>`;
  const refs = (s.referrers || []).length
    ? `<div class="item-meta">From: ${(s.referrers || []).map((r: any) => `${e(r.host)} (${e(r.n)})`).join(", ")}</div>`
    : "";
  return `<div class="app-stats">${stat(s.visitors, "visitors")}${stat(s.views, "page views")}${stat(s.signups, "sign-ups")}</div><div class="item-meta app-center">last 7 days</div>${refs}`;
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

function appCard(i: AppsColumnInput, a: any): string {
  const name = String(a.name);
  const main = name === MAIN_APP;
  const attrs = ` data-app="${e(name)}"`;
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
  const domains = exists || main ? domainRow(i, a, "production") + (exists ? domainRow(i, a, "preview") : "") : "";
  const analytics = main
    ? `<div class="section-item app-analytics"${attrs}>${statsHTML(i.site)}</div>`
    : `<div class="app-analytics"${attrs}></div>`;
  return `<div class="section app-card${main ? " app-main" : ""}"${attrs}><h3>${title}</h3>`
    + (address ? `<div class="section-item">${address}</div>` : "")
    + `<div class="section-item"><div class="app-row">${status}</div>${error}${notYet}</div>`
    + (domains ? `<div class="section-item app-domains">${domains}</div>` : "")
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
    .app-domain + .app-domain { margin-top: 10px; }
    .app-domain-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
    .app-domain-input { flex: 1; min-width: 0; padding: 6px 8px; font-size: 13px; border: 1px solid #ccc; border-radius: 4px; background: transparent; color: inherit; }
    .app-help { line-height: 1.5; }
    .app-help code { word-break: break-all; }
    .app-error { color: #c0392b; }
    .app-muted { color: #999; }
    .app-stats { display: flex; gap: 8px; text-align: center; }
    .app-stat { flex: 1; }
    .app-stat-n { font-size: 20px; font-weight: 700; }
    .app-stat-l { font-size: 11px; color: #888; }
    .app-center { text-align: center; }
    .app-signup { justify-content: space-between; flex-wrap: nowrap; font-size: 12px; }
    .app-signup-email { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    @media (prefers-color-scheme: dark) {
      .app-domain-input { border-color: #444; }
    }`;

/** Browser version of appsColumnHTML (ES5), plus the handlers of the Apps
 *  column. Uses COMPANY_ID, paintLocalTimes() and refreshDashboard() of the
 *  dashboard. APPS_STATE holds the last data and the domain-row ui state. */
export const APPS_SCRIPT = String.raw`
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
    function appDomainStatus(d) {
      if (!d.verified) return { label: 'Verify ownership', badge: 'todo' };
      if (d.status === 'active' && d.sslStatus === 'active') return { label: 'Active', badge: 'completed' };
      if (d.status === 'active') return { label: 'SSL pending', badge: 'in_progress' };
      if (!d.status || d.status === 'pending') return { label: 'Pending', badge: 'todo' };
      return { label: String(d.status).replace(/_/g, ' '), badge: 'failed' };
    }
    function appsDomainRow(i, app, env) {
      var e = appsEsc, name = String(app.name), main = name === APPS_MAIN;
      var d = null;
      (i.domains || []).forEach(function(x) { if (!d && x && x.app === name && x.env === env) d = x; });
      var ui = (i.ui || {})[name + ':' + env] || {};
      var attrs = ' data-app="' + e(name) + '" data-env="' + e(env) + '"';
      var msg = ui.msg ? '<div class="item-meta app-error">' + e(ui.msg) + '</div>' : '';
      if (d) {
        var st = appDomainStatus(d), h = e(d.hostname);
        var html = '<div class="app-domain"' + attrs + '><div class="app-row"><span class="app-domain-name">' + (d.active ? '<a href="https://' + h + '" target="_blank" rel="noopener" class="app-link">' + h + '</a>' : h) + '</span>' + (env === 'preview' ? '<span class="item-meta app-inline">preview</span>' : '') + '<span class="badge badge-' + e(st.badge) + '">' + e(st.label) + '</span></div>';
        if (!d.active) {
          html += '<div class="item-meta app-help">Add ' + (d.verified ? 'this DNS record' : 'these DNS records') + ' at your domain provider:</div>';
          if (d.txtRequired) {
            html += '<div class="item-meta app-help">This domain was used on OpenPolsia before, so please confirm you own it:</div>';
            html += '<div class="item-meta app-help">TXT <code>' + e(d.txt && d.txt.name) + '</code> = <code>' + e(d.txt && d.txt.value) + '</code></div>';
          }
          html += '<div class="item-meta app-help">CNAME <code>' + h + '</code> &rarr; <code>' + e((d.cname && d.cname.target) || 'fallback.openpolsia.com') + '</code></div>';
          html += '<div class="item-meta app-help">A subdomain like www is easiest. For a root domain (without www) your DNS provider must support CNAME flattening or an ALIAS record. DNS changes can take up to an hour.</div>';
          if (d.verified && d.status !== 'active') html += '<div class="item-meta">Waiting for the CNAME record.</div>';
          if (d.status === 'active') html += '<div class="item-meta">DNS found. The certificate is being issued, usually within minutes.</div>';
        }
        html += (d.errors || []).map(function(x) { return '<div class="item-meta app-error">' + e(x) + '</div>'; }).join('');
        html += ui.busy
          ? '<div class="app-row"><span class="item-meta">Working...</span></div>'
          : '<div class="app-row"><button type="button" class="link-btn app-action"' + attrs + ' onclick="appDomainCheck(this)">Check again</button><button type="button" class="link-btn app-action"' + attrs + ' onclick="appDomainRemove(this)">Remove</button></div>';
        return html + msg + '</div>';
      }
      if (!i.eligible) {
        if (!main || env !== 'production') return '';
        return '<div class="app-domain"' + attrs + '><div class="item-meta">' + (i.inactive ? 'Use your own domain: available once this company is active.' : 'Use your own domain: available on the Company plan. <a href="/pricing" style="color:inherit">See pricing</a>') + '</div></div>';
      }
      if (env === 'preview' && !app.preview) return '';
      if (ui.formOpen) {
        return '<div class="app-domain"' + attrs + '><div class="item-meta">' + (env === 'preview' ? 'A domain for the latest preview (never shown in search engines)' : 'Use your own domain') + '</div><div class="app-row"><input type="text" class="app-domain-input"' + attrs + ' placeholder="' + (env === 'preview' ? 'preview.mybusiness.com' : 'www.mybusiness.com') + '" maxlength="253" autocomplete="off" spellcheck="false" onkeydown="if(event.key===\'Enter\')appDomainConnect(this)"><button type="button" class="billing-btn billing-btn-sm"' + attrs + ' onclick="appDomainConnect(this)"' + (ui.busy ? ' disabled' : '') + '>' + (ui.busy ? 'Connecting...' : 'Connect') + '</button></div><div class="item-meta">A subdomain like ' + (env === 'preview' ? 'preview' : 'www') + '.mybusiness.com is easiest. <button type="button" class="link-btn"' + attrs + ' onclick="appDomainForm(this)">Cancel</button></div>' + msg + '</div>';
      }
      return '<div class="app-domain"' + attrs + '><button type="button" class="link-btn app-action"' + attrs + ' onclick="appDomainForm(this)">' + (env === 'preview' ? 'Preview on your own domain' : 'Use your own domain') + '</button>' + msg + '</div>';
    }
    function appsStats(site) {
      var e = appsEsc, s = site || { visitors: 0, views: 0, signups: 0, referrers: [] };
      var stat = function(n, l) { return '<div class="app-stat"><div class="app-stat-n">' + e(Number(n) || 0) + '</div><div class="app-stat-l">' + l + '</div></div>'; };
      var refs = (s.referrers || []).length
        ? '<div class="item-meta">From: ' + (s.referrers || []).map(function(r) { return e(r.host) + ' (' + e(r.n) + ')'; }).join(', ') + '</div>'
        : '';
      return '<div class="app-stats">' + stat(s.visitors, 'visitors') + stat(s.views, 'page views') + stat(s.signups, 'sign-ups') + '</div><div class="item-meta app-center">last 7 days</div>' + refs;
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
    function appsCard(i, a) {
      var e = appsEsc, name = String(a.name), main = name === APPS_MAIN;
      var attrs = ' data-app="' + e(name) + '"';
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
      var domains = exists || main ? appsDomainRow(i, a, 'production') + (exists ? appsDomainRow(i, a, 'preview') : '') : '';
      var analytics = main
        ? '<div class="section-item app-analytics"' + attrs + '>' + appsStats(i.site) + '</div>'
        : '<div class="app-analytics"' + attrs + '></div>';
      return '<div class="section app-card' + (main ? ' app-main' : '') + '"' + attrs + '><h3>' + title + '</h3>'
        + (address ? '<div class="section-item">' + address + '</div>' : '')
        + '<div class="section-item"><div class="app-row">' + status + '</div>' + error + notYet + '</div>'
        + (domains ? '<div class="section-item app-domains">' + domains + '</div>' : '')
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
      return { apps: s.apps, site: s.site, signups: s.signups, domains: s.domains, slug: COMPANY_SLUG, protocol: PROTOCOL, baseDomain: BASE_DOMAIN, eligible: s.eligible, inactive: s.inactive, subscribed: s.subscribed, ui: s.ui };
    }
    function paintApps() {
      var box = document.getElementById('apps-cards');
      if (!box) return;
      var typed = {};
      box.querySelectorAll('.app-domain-input').forEach(function(x) { if (x.value) typed[x.getAttribute('data-app') + ':' + x.getAttribute('data-env')] = x.value; });
      box.outerHTML = renderAppsColumn(appsInput());
      var again = document.getElementById('apps-cards');
      if (!again) return;
      again.querySelectorAll('.app-domain-input').forEach(function(x) { var k = x.getAttribute('data-app') + ':' + x.getAttribute('data-env'); if (typed[k]) x.value = typed[k]; });
      paintLocalTimes(again);
    }
    function appsUi(el) {
      var k = el.getAttribute('data-app') + ':' + el.getAttribute('data-env');
      return (APPS_STATE.ui[k] = APPS_STATE.ui[k] || {});
    }
    function appDomainForm(el) {
      var ui = appsUi(el);
      ui.formOpen = !ui.formOpen;
      ui.msg = '';
      paintApps();
      var box = document.getElementById('apps-cards');
      var input = box && box.querySelector('.app-domain-input[data-app="' + el.getAttribute('data-app') + '"][data-env="' + el.getAttribute('data-env') + '"]');
      if (input) input.focus();
    }
    function appDomainRequest(el, method, body) {
      var app = el.getAttribute('data-app'), env = el.getAttribute('data-env');
      var ui = appsUi(el);
      ui.busy = true;
      ui.msg = '';
      paintApps();
      return fetch('/api/company/' + COMPANY_ID + '/domain?app=' + encodeURIComponent(app) + '&env=' + encodeURIComponent(env), {
        method: method,
        credentials: 'include',
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined
      })
        .then(function(r) { return r.json().catch(function() { return { error: 'Something went wrong.' }; }); })
        .then(function(data) {
          ui.busy = false;
          if (data.error) {
            ui.msg = data.error;
          } else {
            if (typeof data.eligible === 'boolean') APPS_STATE.eligible = data.eligible;
            APPS_STATE.domains = (APPS_STATE.domains || []).filter(function(x) { return !(x && x.app === app && x.env === env); });
            if (data.domain) APPS_STATE.domains.push(data.domain);
            ui.formOpen = false;
          }
          paintApps();
        })
        .catch(function() {
          ui.busy = false;
          ui.msg = 'Something went wrong. Please try again.';
          paintApps();
        });
    }
    function appDomainConnect(el) {
      var box = document.getElementById('apps-cards');
      var input = box && box.querySelector('.app-domain-input[data-app="' + el.getAttribute('data-app') + '"][data-env="' + el.getAttribute('data-env') + '"]');
      var hostname = input ? input.value.trim() : '';
      if (!hostname) { appsUi(el).msg = 'Enter a domain, for example www.mybusiness.com.'; paintApps(); return; }
      appDomainRequest(el, 'POST', { hostname: hostname });
    }
    function appDomainCheck(el) { appDomainRequest(el, 'GET'); }
    function appDomainRemove(el) {
      var app = el.getAttribute('data-app'), env = el.getAttribute('data-env'), d = null;
      (APPS_STATE.domains || []).forEach(function(x) { if (!d && x && x.app === app && x.env === env) d = x; });
      if (!d) return;
      if (!confirm('Remove ' + d.hostname + '? ' + (app === APPS_MAIN && env === 'production' ? 'Your website stays on its openpolsia.com address.' : 'The app stays on its openpolsia.com address.'))) return;
      appDomainRequest(el, 'DELETE');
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
    // Domains that aren't live yet: refresh their status from Cloudflare once
    function appsCheckPendingDomains() {
      (APPS_STATE.domains || []).forEach(function(d) {
        if (d && !d.active) appDomainRequest({ getAttribute: function(k) { return k === 'data-app' ? d.app : d.env; } }, 'GET');
      });
    }
`;
