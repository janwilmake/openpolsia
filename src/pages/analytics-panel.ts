// The analytics panel of one app (the website is app "site"), with a 7/30
// day switch. Always the live version: a preview's numbers are still
// collected (analytics.ts) but not shown here. Each app card in the Apps
// column (apps-card.ts) holds two parts:
//
//   analyticsPanelHost(app)    the one line on the card: visitors, page
//                              views, form submissions, a sparkline, the
//                              switch, and the errors visitors hit (only
//                              when there are any, in red)
//   analyticsDetailsHost(app)  the Details fold, lower on the card: visitors
//                              per day (chart and table), every number with
//                              its change, sources, pages, countries, forms,
//                              API calls, errors, AI crawlers, search
//                              engines, scanner probes, other bots, and how
//                              it is counted
//   mountAnalyticsPanels(root) browser: load and paint them
//
// (anHost / anDetailsHost in the browser give the same HTML.) A host loads
// GET /api/company/:COMPANY_ID/analytics?app&env=production&days and paints
// it with renderAnalyticsPanel and renderAnalyticsDetails
// (ANALYTICS_PANEL_SCRIPT, the only renderers). Paths, sources and bot names
// come from visitors: all escaped.
import { escapeHtml } from "../types";

/** Placeholder the browser fills (mountAnalyticsPanels). */
export function analyticsPanelHost(app: string): string {
  return `<div class="an-host" data-app="${escapeHtml(app)}"><div class="an-loading">Loading numbers...</div></div>`;
}

/** The Details fold, hidden until there are numbers to show. */
export function analyticsDetailsHost(app: string): string {
  return `<details class="section-item an-fold" data-app="${escapeHtml(app)}" data-an-key="more" hidden><summary>Details</summary><div class="an-details"></div></details>`;
}

export const ANALYTICS_PANEL_CSS = `
  .an-host, .an-fold { --an-bar: #257de0; --an-fg: var(--fg, #111); --an-muted: var(--muted, #777); --an-line: var(--line, #ddd); --an-soft: var(--line-soft, #eee); --an-bad: #c0392b; font-size: 13px; color: var(--an-fg); }
  @media (prefers-color-scheme: dark) { .an-host, .an-fold { --an-bar: #338ced; --an-bad: #ff6b5b; } }
  .an-loading, .an-empty { color: var(--an-muted); }
  .an-line { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 6px 12px; }
  .an-figs { display: flex; gap: 18px; min-width: 0; font-variant-numeric: lining-nums tabular-nums; }
  .an-fig { display: flex; flex-direction: column; white-space: nowrap; font-size: 11px; line-height: 1.3; color: var(--an-muted); }
  .an-fig b { font-size: 16px; color: var(--an-fg); font-weight: 600; }
  .an-side { display: flex; flex-direction: column; align-items: flex-end; gap: 5px; margin-left: auto; }
  .an-line > .an-empty { flex: 1 1 160px; }
  .an-spark { display: block; width: 56px; height: 16px; }
  .an-spark rect { fill: var(--an-bar); opacity: .7; }
  .an-seg { display: inline-flex; border: 1px solid var(--an-line); border-radius: 10px; overflow: hidden; }
  .an-seg button { font: inherit; font-size: 11px; line-height: 1.4; padding: 0 7px; border: 0; background: transparent; color: var(--an-muted); cursor: pointer; }
  .an-seg button[aria-pressed="true"] { background: var(--an-soft); color: var(--an-fg); }
  .an-err { display: inline-block; margin-top: 6px; padding: 0; border: 0; background: none; font: inherit; font-size: 13px; color: var(--an-bad); cursor: pointer; }
  .an-err:hover { text-decoration: underline; }
  .an-fold > summary { cursor: pointer; font-size: 13px; color: var(--an-muted); }
  .an-details { padding-top: 6px; }
  .an-chart-title { font-size: 12px; font-weight: 600; margin: 4px 0; }
  .an-chart svg { display: block; width: 100%; height: auto; overflow: visible; }
  .an-chart .an-bar { fill: var(--an-bar); }
  .an-chart .an-hit { fill: transparent; }
  .an-chart .an-hit:hover + .an-bar, .an-chart g:hover .an-bar { opacity: .75; }
  .an-chart .an-axis { stroke: var(--an-line); stroke-width: 1; }
  .an-chart text { fill: var(--an-muted); font-size: 10px; font-family: inherit; }
  .an-table summary { cursor: pointer; font-size: 12px; color: var(--an-muted); margin: 6px 0; }
  .an-note { margin-top: 12px; font-size: 11px; color: var(--an-muted); }
  .an-table table { border-collapse: collapse; width: 100%; font-size: 12px; font-variant-numeric: tabular-nums; }
  .an-table th, .an-table td { text-align: left; padding: 2px 6px 2px 0; border-bottom: 1px solid var(--an-soft); }
  .an-table td + td, .an-table th + th { text-align: right; }
  .an-sec { margin-top: 12px; }
  .an-sec h4 { font-size: 12px; font-weight: 600; margin-bottom: 4px; }
  .an-list { list-style: none; padding: 0; margin: 0; }
  .an-list li { display: flex; justify-content: space-between; gap: 8px; padding: 2px 0; border-bottom: 1px solid var(--an-soft); }
  .an-list .an-k { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .an-list .an-n { flex: none; font-variant-numeric: tabular-nums; color: var(--an-muted); }
  .an-list .an-what, .an-list .an-d { color: var(--an-muted); font-size: 11px; }
  .an-list.an-bad .an-n { color: var(--an-bad); }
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

    function anAny(t) {
      return (t.views || 0) + (t.forms || 0) + (t.api || 0) + (t.ai || 0) + (t.search || 0) + (t.bots || 0) + (t.e4 || 0) + (t.e5 || 0) + (t.exc || 0) + (t.probes || 0) > 0;
    }
    function anDelta(cur, prev, days) {
      if (!prev) return '';
      var pct = Math.round((((cur || 0) - prev) / prev) * 100);
      return (pct > 0 ? '↑ ' + pct : pct < 0 ? '↓ ' + (-pct) : '± 0') + '% vs previous ' + days + ' days';
    }

    /** The line on the card (d: GET /analytics): visitors · page views ·
     *  form submissions, a sparkline of visitors per day and the period
     *  switch; under it, in red, the errors visitors hit (5xx, crashes
     *  included), only when there are any. The rest: renderAnalyticsDetails. */
    function renderAnalyticsPanel(d) {
      var t = d.totals || {}, p = d.previous || {}, days = d.days || 7;
      var seg = '<span class="an-seg" role="group" aria-label="Period">' + [[7, '7d', '7 days'], [30, '30d', '30 days']].map(function(it) {
        return '<button type="button" data-an-set="days" data-v="' + it[0] + '" aria-label="' + it[2] + '" aria-pressed="' + (String(it[0]) === String(days) ? 'true' : 'false') + '">' + it[1] + '</button>';
      }).join('') + '</span>';
      if (!anAny(t)) {
        return '<div class="an-panel"><div class="an-line"><span class="an-empty">No visits in the last ' + days + ' days yet. Share the link in a post or an email to get the first ones.</span><span class="an-side">' + seg + '</span></div></div>';
      }
      var fig = function(n, one, many, prev, plus) {
        var tip = anDelta(n, prev, days);
        return '<span class="an-fig"' + (tip ? ' title="' + anEsc(tip) + '"' : '') + '><b>' + anNum(n) + (plus ? '+' : '') + '</b> ' + (Number(n) === 1 && !plus ? one : many) + '</span>';
      };
      var figs = [fig(t.visitors, 'visitor', 'visitors', p.visitors, d.visitorsCapped), fig(t.views, 'page view', 'page views', p.views)];
      if (t.forms) figs.push(fig(t.forms, 'form submission', 'form submissions', p.forms));
      // Sparkline: visitors per day, one bar each
      var series = d.series || [], max = 0;
      series.forEach(function(s) { if (s.visitors > max) max = s.visitors; });
      var W = 56, H = 16, n = Math.max(series.length, 1), gap = n > 10 ? 0.5 : 1.5, bw = (W - gap * (n - 1)) / n;
      var spark = '<svg class="an-spark" viewBox="0 0 ' + W + ' ' + H + '" aria-hidden="true"><title>Visitors per day</title>' + series.map(function(s, i) {
        var h = max && s.visitors ? Math.max(1, (s.visitors / max) * H) : 0;
        return h ? '<rect x="' + (i * (bw + gap)).toFixed(2) + '" y="' + (H - h).toFixed(2) + '" width="' + bw.toFixed(2) + '" height="' + h.toFixed(2) + '"/>' : '';
      }).join('') + '</svg>';
      var html = '<div class="an-panel"><div class="an-line"><span class="an-figs">' + figs.join('') + '</span><span class="an-side">' + spark + seg + '</span></div>';
      if (t.e5) html += '<button type="button" class="an-err" data-an-open="more">' + anNum(t.e5) + (t.e5 === 1 ? ' error' : ' errors') + ' for visitors</button>';
      return html + '</div>';
    }

    /** The Details fold of the card: everything else. '' without numbers. */
    function renderAnalyticsDetails(d) {
      var t = d.totals || {}, p = d.previous || {}, days = d.days || 7;
      if (!anAny(t)) return '';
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
      var html = '<div class="an-chart"><div class="an-chart-title">Visitors per day</div>'
        + '<svg viewBox="0 -12 ' + W + ' ' + (H + 28) + '" role="img" aria-label="Visitors per day, last ' + days + ' days, at most ' + anNum(max) + ' a day">'
        + '<line class="an-axis" x1="0" x2="' + W + '" y1="0" y2="0" stroke-dasharray="2 3"/><text x="0" y="-3">' + anNum(max) + '</text>'
        + bars
        + '<line class="an-axis" x1="0" x2="' + W + '" y1="' + H + '" y2="' + H + '"/>'
        + (series.length ? '<text x="0" y="' + (H + 13) + '">' + anEsc(anDay(series[0].day)) + '</text><text x="' + W + '" y="' + (H + 13) + '" text-anchor="end">' + anEsc(anDay(series[series.length - 1].day)) + '</text>' : '')
        + '</svg></div>'
        + '<details class="an-table" data-an-key="table"><summary>Show as table</summary><table><thead><tr><th>Day (UTC)</th><th>Visitors</th><th>Page views</th><th>AI</th></tr></thead><tbody>'
        + series.slice().reverse().map(function(s) { return '<tr><td>' + anEsc(anDay(s.day)) + '</td><td>' + anNum(s.visitors) + '</td><td>' + anNum(s.views) + '</td><td>' + anNum(s.ai) + '</td></tr>'; }).join('')
        + '</tbody></table></details>';

      var list = function(title, rows, label, cls) {
        if (!rows || !rows.length) return '';
        return '<div class="an-sec"><h4>' + title + '</h4><ul class="an-list' + (cls ? ' ' + cls : '') + '">' + rows.map(function(r) {
          var k = label ? label(r) : anEsc(r.key);
          return '<li><span class="an-k" title="' + anEsc(r.key) + '">' + k + '</span><span class="an-n">' + anNum(r.n) + '</span></li>';
        }).join('') + '</ul></div>';
      };
      // Every number of the period, with its change
      var nums = [['visitors', t.visitors, p.visitors, d.visitorsCapped], ['page views', t.views, p.views], ['form submissions', t.forms, p.forms], ['API calls', t.api, p.api],
        ['AI crawler requests', t.ai, p.ai], ['search engine requests', t.search, p.search]].filter(function(x, i) { return i < 2 || x[1]; });
      html += '<div class="an-sec"><h4>Last ' + days + ' days</h4><ul class="an-list">' + nums.map(function(x) {
        var dl = anDelta(x[1], x[2], days);
        return '<li><span class="an-k">' + x[0] + (dl ? ' <span class="an-d">' + anEsc(dl) + '</span>' : '') + '</span><span class="an-n">' + anNum(x[1]) + (x[3] ? '+' : '') + '</span></li>';
      }).join('') + '</ul></div>';
      html += list('Where visitors come from', d.sources)
        + list('Top pages', d.pages)
        + list('Countries', d.countries, function(r) { return anEsc(anCountry(r.key)); })
        + list('Form submissions', d.forms, function(r) { return 'POST ' + anEsc(r.key); })
        + list('API calls', d.apiCalls);
      // Errors: the ones that matter first (5xx, crashes), then missing pages
      var errs = d.errors || [];
      var row = function(e) { return { key: (e.status ? e.status + ' ' : '') + e.path, n: e.n }; };
      html += '<div class="an-errors">' + list('Errors for visitors', errs.filter(function(e) { return e.status >= 500; }).map(row), null, 'an-bad')
        + list('App crashes', d.exceptions, null, 'an-bad') + '</div>'
        + list('Pages not found', errs.filter(function(e) { return !(e.status >= 500); }).map(row));
      if (d.ai && d.ai.length) {
        html += '<div class="an-sec"><h4>Read by AI</h4><ul class="an-list">' + d.ai.map(function(a) {
          return '<li style="display:block"><div style="display:flex;justify-content:space-between;gap:8px"><span class="an-k">' + anEsc(a.name)
            + (a.what ? ' <span class="an-what">' + anEsc(a.what) + '</span>' : '') + '</span><span class="an-n">' + anNum(a.n) + '</span></div>'
            + (a.pages && a.pages.length ? '<ul class="an-sub">' + a.pages.map(function(pg) { return '<li><span class="an-k" title="' + anEsc(pg.path) + '">' + anEsc(pg.path) + '</span> <span class="an-n">' + anNum(pg.n) + '</span></li>'; }).join('') + '</ul>' : '')
            + '</li>';
        }).join('') + '</ul></div>';
      }
      html += list('Search engines', d.search && d.search.map(function(a) { return { key: a.name, n: a.n, what: a.what }; }), function(r) {
        return anEsc(r.key) + (r.what ? ' <span class="an-what">' + anEsc(r.what) + '</span>' : '');
      });
      html += list('Scanner probes (' + anNum(t.probes) + ')', d.probes);
      html += list('Other bots (' + anNum(t.bots) + ' requests' + (t.berr ? ', ' + anNum(t.berr) + ' failed' : '') + ')', d.bots);
      return html + '<div class="an-note">Counted without cookies; no IP addresses are stored. Bots, AI crawlers, search engines and scanners aren&#39;t counted as visitors. Days in UTC.</div>';
    }

    /** The placeholder of one app's panel (same HTML as analyticsPanelHost on the server). */
    function anHost(app) {
      var a = String(app == null ? '' : app).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      return '<div class="an-host" data-app="' + a + '"><div class="an-loading">Loading numbers...</div></div>';
    }
    /** The Details fold (same HTML as analyticsDetailsHost on the server). */
    function anDetailsHost(app) {
      var a = String(app == null ? '' : app).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      return '<details class="section-item an-fold" data-app="' + a + '" data-an-key="more" hidden><summary>Details</summary><div class="an-details"></div></details>';
    }

    // Per app: the chosen period, the open folds, and the last
    // numbers (repainted at once after the Apps column re-renders; fetched
    // again after a minute or on a switch)
    var AN_PREFS = {}, AN_CACHE = {}, AN_FRESH_MS = 60000;
    function anCompany() { return typeof COMPANY_ID !== 'undefined' ? COMPANY_ID : ''; }
    function anPref(app) { return (AN_PREFS[anCompany() + '/' + app] = AN_PREFS[anCompany() + '/' + app] || { days: 7, open: {} }); }
    /** The Details fold of the host's app card (null outside a card). */
    function anFold(host) {
      var card = host.closest ? host.closest('.app-card') : null;
      return card ? card.querySelector('details.an-fold') : null;
    }
    function anPaint(host, d) {
      var pref = anPref(host.getAttribute('data-app') || 'site');
      host.innerHTML = renderAnalyticsPanel(d);
      var fold = anFold(host);
      if (fold) {
        var more = renderAnalyticsDetails(d);
        fold.querySelector('.an-details').innerHTML = more;
        fold.hidden = !more;
      }
      var folds = [];
      [host, fold].forEach(function(root) {
        if (!root) return;
        if (root.getAttribute('data-an-key')) folds.push(root);
        var inner = root.querySelectorAll('details[data-an-key]');
        for (var k = 0; k < inner.length; k++) folds.push(inner[k]);
      });
      for (var i = 0; i < folds.length; i++) if (pref.open[folds[i].getAttribute('data-an-key')]) folds[i].open = true;
    }
    function anLoad(host, force) {
      var app = host.getAttribute('data-app') || 'site';
      var pref = anPref(app);
      var key = anCompany() + '/' + app + '/' + pref.days;
      var hit = AN_CACHE[key];
      if (hit) anPaint(host, hit.d);
      if (hit && !force && Date.now() - hit.at < AN_FRESH_MS) return;
      host.setAttribute('aria-busy', 'true');
      fetch('/api/company/' + encodeURIComponent(anCompany()) + '/analytics?app=' + encodeURIComponent(app) + '&env=production&days=' + pref.days, { credentials: 'include' })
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
        var t = e.target && e.target.closest ? e.target : null;
        // The red error count opens Details at the errors
        var open = t && t.closest('[data-an-open]');
        var fold = open && open.closest('.an-host') && anFold(open.closest('.an-host'));
        if (fold) {
          fold.hidden = false;
          fold.open = true;
          var at = fold.querySelector('.an-errors') || fold;
          if (at.scrollIntoView) at.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
          return;
        }
        var b = t && t.closest('[data-an-set]');
        var host = b && b.closest('.an-host');
        if (!host) return;
        var pref = anPref(host.getAttribute('data-app') || 'site');
        if (b.getAttribute('data-an-set') === 'days') pref.days = b.getAttribute('data-v') === '30' ? 30 : 7;
        anLoad(host, true);
      });
      // Remember which folds are open (toggle doesn't bubble: capture)
      document.addEventListener('toggle', function(e) {
        var el = e.target;
        if (!el || !el.getAttribute || !el.getAttribute('data-an-key')) return;
        var owner = el.closest && el.closest('.an-host, .an-fold');
        if (owner) anPref(owner.getAttribute('data-app') || 'site').open[el.getAttribute('data-an-key')] = el.open;
      }, true);
    }
`;
