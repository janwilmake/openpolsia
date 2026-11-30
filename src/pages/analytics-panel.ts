// The analytics panel of one app (the website is app "site"): visitors per
// day, sources, pages, countries, form submissions, AI crawlers, errors,
// with a 7/30 day switch and a live/preview switch. Each app card in the
// Apps column (apps-card.ts) holds one:
//
//   analyticsPanelHost(app, hasPreview)   placeholder (server; anHost in the
//                                          browser gives the same HTML)
//   mountAnalyticsPanels(root)            browser: load and paint them
//
// A host loads GET /api/company/:COMPANY_ID/analytics?app&env&days and
// paints it with renderAnalyticsPanel (ANALYTICS_PANEL_SCRIPT, the only
// renderer). Paths, sources and bot names come from visitors: all escaped.
import { escapeHtml } from "../types";

/** Placeholder the browser fills (mountAnalyticsPanels). */
export function analyticsPanelHost(app: string, hasPreview: boolean): string {
  return `<div class="an-host" data-app="${escapeHtml(app)}" data-preview="${hasPreview ? "1" : "0"}"><div class="an-loading">Loading numbers...</div></div>`;
}

export const ANALYTICS_PANEL_CSS = `
  .an-host { --an-bar: #257de0; --an-fg: var(--fg, #111); --an-muted: var(--muted, #777); --an-line: var(--line, #ddd); --an-soft: var(--line-soft, #eee); font-size: 13px; color: var(--an-fg); }
  @media (prefers-color-scheme: dark) { .an-host { --an-bar: #338ced; } }
  .an-loading, .an-empty { color: var(--an-muted); padding: 8px 0; }
  .an-controls { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 10px; }
  .an-seg { display: inline-flex; border: 1px solid var(--an-line); border-radius: 14px; overflow: hidden; }
  .an-seg button { font: inherit; font-size: 12px; padding: 3px 10px; border: 0; background: transparent; color: var(--an-muted); cursor: pointer; }
  .an-seg button[aria-pressed="true"] { background: var(--an-fg); color: var(--bg, #fff); }
  .an-stats { display: grid; grid-template-columns: repeat(auto-fill, minmax(88px, 1fr)); gap: 8px; margin-bottom: 10px; }
  .an-stat-n { font-size: 18px; font-weight: 700; font-variant-numeric: tabular-nums; }
  .an-stat-l, .an-stat-d, .an-note { font-size: 11px; color: var(--an-muted); }
  .an-chart-title { font-size: 12px; font-weight: 600; margin: 4px 0; }
  .an-chart svg { display: block; width: 100%; height: auto; overflow: visible; }
  .an-chart .an-bar { fill: var(--an-bar); }
  .an-chart .an-hit { fill: transparent; }
  .an-chart .an-hit:hover + .an-bar, .an-chart g:hover .an-bar { opacity: .75; }
  .an-chart .an-axis { stroke: var(--an-line); stroke-width: 1; }
  .an-chart text { fill: var(--an-muted); font-size: 10px; font-family: inherit; }
  .an-table summary, .an-more summary { cursor: pointer; font-size: 12px; color: var(--an-muted); margin: 6px 0; }
  .an-note { margin-top: 8px; }
  .an-table table { border-collapse: collapse; width: 100%; font-size: 12px; font-variant-numeric: tabular-nums; }
  .an-table th, .an-table td { text-align: left; padding: 2px 6px 2px 0; border-bottom: 1px solid var(--an-soft); }
  .an-table td + td, .an-table th + th { text-align: right; }
  .an-sec { margin-top: 10px; }
  .an-sec h4 { font-size: 12px; font-weight: 600; margin-bottom: 4px; }
  .an-list { list-style: none; padding: 0; margin: 0; }
  .an-list li { display: flex; justify-content: space-between; gap: 8px; padding: 2px 0; border-bottom: 1px solid var(--an-soft); }
  .an-list .an-k { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .an-list .an-n { flex: none; font-variant-numeric: tabular-nums; color: var(--an-muted); }
  .an-list .an-what { color: var(--an-muted); font-size: 11px; }
  .an-sub { list-style: none; padding: 0 0 4px 10px; margin: 0; font-size: 12px; }
  .an-sub li { border: 0; padding: 0; }
`;

/** Browser side: renderAnalyticsPanel (pure: data -> HTML) and the loader. */
export const ANALYTICS_PANEL_SCRIPT = String.raw`
    function anEsc(v) {
      return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }
    function anNum(n) { return Number(n || 0).toLocaleString('en-US'); }
    function anDay(day, withYear) {
      var d = new Date(day + 'T00:00:00Z');
      return isNaN(d) ? String(day) : d.toLocaleDateString('en-US', withYear ? { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' } : { month: 'short', day: 'numeric', timeZone: 'UTC' });
    }
    function anCountry(code) {
      try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(code) || code; } catch (e) { return code; }
    }

    /** The whole panel for one app environment. d: GET /analytics;
     *  opts.hasPreview shows the live/preview switch. */
    function renderAnalyticsPanel(d, opts) {
      opts = opts || {};
      var t = d.totals || {}, p = d.previous || {}, days = d.days || 7, preview = d.env === 'preview';
      var seg = function(label, key, items) {
        return '<div class="an-seg" role="group" aria-label="' + label + '">' + items.map(function(it) {
          return '<button type="button" data-an-set="' + key + '" data-v="' + it[0] + '" aria-pressed="' + (String(it[0]) === String(key === 'days' ? days : d.env) ? 'true' : 'false') + '">' + it[1] + '</button>';
        }).join('') + '</div>';
      };
      var html = '<div class="an-panel"><div class="an-controls">' + seg('Period', 'days', [[7, '7 days'], [30, '30 days']])
        + (opts.hasPreview ? seg('Version', 'env', [['production', 'Live'], ['preview', 'Preview']]) : '') + '</div>';

      var any = (t.views || 0) + (t.forms || 0) + (t.api || 0) + (t.ai || 0) + (t.search || 0) + (t.bots || 0) + (t.e4 || 0) + (t.e5 || 0) + (t.exc || 0);
      if (!any) {
        return html + '<div class="an-empty">No visits ' + (preview ? 'to the preview ' : '') + 'in the last ' + days + ' days yet.'
          + (preview ? '' : ' Share the link in a post or an email to get the first ones.') + '</div></div>';
      }

      var delta = function(cur, prev) {
        if (!prev) return '';
        var pct = Math.round(((cur - prev) / prev) * 100);
        return (pct > 0 ? '↑ ' + pct : pct < 0 ? '↓ ' + (-pct) : '± 0') + '% vs previous ' + days + ' days';
      };
      var stat = function(n, label, sub, plus) {
        return '<div><div class="an-stat-n">' + anNum(n) + (plus ? '+' : '') + '</div><div class="an-stat-l">' + label + '</div>' + (sub ? '<div class="an-stat-d">' + sub + '</div>' : '') + '</div>';
      };
      // Errors visitors got (bots' errors are only in the bots list)
      var errors = (t.e4 || 0) + (t.e5 || 0);
      html += '<div class="an-stats">'
        + stat(t.visitors, 'visitors', delta(t.visitors || 0, p.visitors || 0), d.visitorsCapped)
        + stat(t.views, 'page views', delta(t.views || 0, p.views || 0))
        + (t.forms ? stat(t.forms, 'form submissions', delta(t.forms, p.forms || 0)) : '')
        + (t.api ? stat(t.api, 'API calls', delta(t.api, p.api || 0)) : '')
        + stat(t.ai, 'AI crawler requests', delta(t.ai || 0, p.ai || 0))
        + (t.search ? stat(t.search, 'search engine requests', delta(t.search, p.search || 0)) : '')
        + (errors || t.exc ? stat(errors, 'errors for visitors', (t.e5 ? anNum(t.e5) + ' server errors' : '') + (t.exc ? (t.e5 ? ', ' : '') + anNum(t.exc) + ' crashes' : '')) : '')
        + '</div>';

      // Visitors per day: one bar per day, rounded top, 2px gaps; hover shows the day
      var series = d.series || [];
      var max = 0;
      series.forEach(function(s) { if (s.visitors > max) max = s.visitors; });
      var W = 300, H = 72, gap = 2, n = Math.max(series.length, 1);
      var bw = (W - gap * (n - 1)) / n;
      var bars = series.map(function(s, i) {
        var x = i * (bw + gap), h = max ? (s.visitors / max) * H : 0, y = H - h, r = Math.min(4, bw / 2, h);
        var tip = '<title>' + anEsc(anDay(s.day, true)) + ': ' + anNum(s.visitors) + ' visitors, ' + anNum(s.views) + ' page views</title>';
        var bar = h > 0
          ? '<path class="an-bar" d="M' + x.toFixed(2) + ',' + H + 'V' + (y + r).toFixed(2) + 'Q' + x.toFixed(2) + ',' + y.toFixed(2) + ' ' + (x + r).toFixed(2) + ',' + y.toFixed(2)
            + 'H' + (x + bw - r).toFixed(2) + 'Q' + (x + bw).toFixed(2) + ',' + y.toFixed(2) + ' ' + (x + bw).toFixed(2) + ',' + (y + r).toFixed(2) + 'V' + H + 'Z"/>'
          : '';
        return '<g>' + tip + '<rect class="an-hit" x="' + x.toFixed(2) + '" y="0" width="' + bw.toFixed(2) + '" height="' + H + '"/>' + bar + '</g>';
      }).join('');
      html += '<div class="an-chart"><div class="an-chart-title">Visitors per day</div>'
        + '<svg viewBox="0 -12 ' + W + ' ' + (H + 28) + '" role="img" aria-label="Visitors per day, last ' + days + ' days, at most ' + anNum(max) + ' a day">'
        + '<line class="an-axis" x1="0" x2="' + W + '" y1="0" y2="0" stroke-dasharray="2 3"/><text x="0" y="-3">' + anNum(max) + '</text>'
        + bars
        + '<line class="an-axis" x1="0" x2="' + W + '" y1="' + H + '" y2="' + H + '"/>'
        + (series.length ? '<text x="0" y="' + (H + 13) + '">' + anEsc(anDay(series[0].day)) + '</text><text x="' + W + '" y="' + (H + 13) + '" text-anchor="end">' + anEsc(anDay(series[series.length - 1].day)) + '</text>' : '')
        + '</svg></div>'
        + '<details class="an-table" data-an-key="table"><summary>Show as table</summary><table><thead><tr><th>Day (UTC)</th><th>Visitors</th><th>Page views</th><th>AI</th></tr></thead><tbody>'
        + series.slice().reverse().map(function(s) { return '<tr><td>' + anEsc(anDay(s.day)) + '</td><td>' + anNum(s.visitors) + '</td><td>' + anNum(s.views) + '</td><td>' + anNum(s.ai) + '</td></tr>'; }).join('')
        + '</tbody></table></details>';

      var list = function(title, rows, label) {
        if (!rows || !rows.length) return '';
        return '<div class="an-sec"><h4>' + title + '</h4><ul class="an-list">' + rows.map(function(r) {
          var k = label ? label(r) : anEsc(r.key);
          return '<li><span class="an-k" title="' + anEsc(r.key) + '">' + k + '</span><span class="an-n">' + anNum(r.n) + '</span></li>';
        }).join('') + '</ul></div>';
      };
      var more = list('Where visitors come from', d.sources)
        + list('Top pages', d.pages)
        + list('Countries', d.countries, function(r) { return anEsc(anCountry(r.key)); })
        + list('Form submissions', d.forms, function(r) { return 'POST ' + anEsc(r.key); })
        + list('API calls', d.apiCalls);
      if (d.ai && d.ai.length) {
        more += '<div class="an-sec"><h4>Read by AI and search engines</h4><ul class="an-list">' + d.ai.map(function(a) {
          return '<li style="display:block"><div style="display:flex;justify-content:space-between;gap:8px"><span class="an-k">' + anEsc(a.name)
            + (a.what ? ' <span class="an-what">' + anEsc(a.what) + '</span>' : '') + '</span><span class="an-n">' + anNum(a.n) + '</span></div>'
            + (a.pages && a.pages.length ? '<ul class="an-sub">' + a.pages.map(function(pg) { return '<li><span class="an-k" title="' + anEsc(pg.path) + '">' + anEsc(pg.path) + '</span> <span class="an-n">' + anNum(pg.n) + '</span></li>'; }).join('') + '</ul>' : '')
            + '</li>';
        }).join('') + '</ul></div>';
      }
      more += list('Search engines', d.search && d.search.map(function(a) { return { key: a.name, n: a.n, what: a.what }; }), function(r) {
        return anEsc(r.key) + (r.what ? ' <span class="an-what">' + anEsc(r.what) + '</span>' : '');
      });
      more += list('Errors visitors got', d.errors && d.errors.map(function(e) { return { key: (e.status ? e.status + ' ' : '') + e.path, n: e.n }; }));
      more += list('App crashes', d.exceptions);
      more += list('Other bots (' + anNum(t.bots) + ' requests' + (t.berr ? ', ' + anNum(t.berr) + ' bot requests failed' : '') + ')', d.bots);
      if (more) html += '<details class="an-more" data-an-key="more"><summary>Sources, pages, crawlers and errors</summary>' + more + '</details>';
      return html + '<div class="an-note">Counted without cookies; no IP addresses are stored. Bots, AI crawlers and search engines aren&#39;t counted as visitors. Days in UTC.</div></div>';
    }

    /** The placeholder of one app's panel (same HTML as analyticsPanelHost on the server). */
    function anHost(app, hasPreview) {
      var a = String(app == null ? '' : app).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      return '<div class="an-host" data-app="' + a + '" data-preview="' + (hasPreview ? '1' : '0') + '"><div class="an-loading">Loading numbers...</div></div>';
    }

    // Per app: the chosen period and version, the open folds, and the last
    // numbers (repainted at once after the Apps column re-renders; fetched
    // again after a minute or on a switch)
    var AN_PREFS = {}, AN_CACHE = {}, AN_FRESH_MS = 60000;
    function anCompany() { return typeof COMPANY_ID !== 'undefined' ? COMPANY_ID : ''; }
    function anPref(app) { return (AN_PREFS[anCompany() + '/' + app] = AN_PREFS[anCompany() + '/' + app] || { env: 'production', days: 7, open: {} }); }
    function anPaint(host, d) {
      var pref = anPref(host.getAttribute('data-app') || 'site');
      host.innerHTML = renderAnalyticsPanel(d, { hasPreview: host.getAttribute('data-preview') === '1' });
      var folds = host.querySelectorAll('details[data-an-key]');
      for (var i = 0; i < folds.length; i++) if (pref.open[folds[i].getAttribute('data-an-key')]) folds[i].open = true;
    }
    function anLoad(host, force) {
      var app = host.getAttribute('data-app') || 'site';
      var pref = anPref(app);
      var key = anCompany() + '/' + app + '/' + pref.env + '/' + pref.days;
      var hit = AN_CACHE[key];
      if (hit) anPaint(host, hit.d);
      if (hit && !force && Date.now() - hit.at < AN_FRESH_MS) return;
      host.setAttribute('aria-busy', 'true');
      fetch('/api/company/' + encodeURIComponent(anCompany()) + '/analytics?app=' + encodeURIComponent(app) + '&env=' + pref.env + '&days=' + pref.days, { credentials: 'include' })
        .then(function(r) { if (!r.ok) throw new Error(String(r.status)); return r.json(); })
        .then(function(d) { AN_CACHE[key] = { d: d, at: Date.now() }; anPaint(host, d); })
        .catch(function() { if (!AN_CACHE[key]) host.innerHTML = '<div class="an-empty">Couldn&#39;t load the numbers. Try again in a moment.</div>'; })
        .then(function() { host.removeAttribute('aria-busy'); });
    }
    /** Load every analytics host under root (call after rendering them). */
    function mountAnalyticsPanels(root) {
      var hosts = (root || document).querySelectorAll('.an-host');
      for (var i = 0; i < hosts.length; i++) anLoad(hosts[i], false);
    }
    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('click', function(e) {
        var b = e.target && e.target.closest ? e.target.closest('[data-an-set]') : null;
        var host = b && b.closest('.an-host');
        if (!host) return;
        var pref = anPref(host.getAttribute('data-app') || 'site');
        if (b.getAttribute('data-an-set') === 'days') pref.days = b.getAttribute('data-v') === '30' ? 30 : 7;
        else pref.env = b.getAttribute('data-v') === 'preview' ? 'preview' : 'production';
        anLoad(host, true);
      });
      // Remember which folds are open (toggle doesn't bubble: capture)
      document.addEventListener('toggle', function(e) {
        var el = e.target;
        if (!el || !el.getAttribute || !el.getAttribute('data-an-key')) return;
        var host = el.closest && el.closest('.an-host');
        if (host) anPref(host.getAttribute('data-app') || 'site').open[el.getAttribute('data-an-key')] = el.open;
      }, true);
    }
`;
