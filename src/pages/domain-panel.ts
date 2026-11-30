// The "own domain" panels of one app, for the app card: "Your address"
// (production: www, plus the bare domain) and "Preview address (optional)"
// (e.g. preview.example.com, the latest preview version).
// domainPanelsHTML() renders both containers with the data the browser
// needs; DOMAIN_PANEL_SCRIPT (include once per page, with DOMAIN_PANEL_CSS)
// renders every .domain-panel on the page with one function
// (renderDomainPanel), also panels added later (a MutationObserver), and
// keeps their state across re-renders of the card. Panels are keyed by
// (company, app, env).
//
// What it does: connect (www by default), the steps for the founder's DNS
// provider with copy buttons, "Connect with Cloudflare" when the domain is
// there, live checks every 30 s (60 s after 10 minutes) while it isn't live,
// "we see / we need" diagnostics, the bare domain, the share link, and the
// replace question after Connect with Cloudflare. All text from the server
// (DNS answers included) is escaped before it's shown.
//
// API (src/domain-routes.ts): /api/company/:id/domains/:app/:env/{status,connect,bare,share},
// /api/domains/cloudflare/{start,replace}.

import { escapeHtml } from "../types";

export interface DomainPanelOpts {
  companyId: string;
  app: string;
  /** The company can use its own domain now (active, subscribed) */
  eligible: boolean;
  /** Not covered by the plan right now (inactive company) */
  inactive?: boolean;
  /** "Connect with Cloudflare" may be shown (see cloudflareConnectAvailable) */
  cloudflare?: boolean;
}

/** The container of one panel. `status` is the server's DomainStatus (or
 *  null); the browser fetches a fresh one right away. */
export function domainPanelHTML(opts: DomainPanelOpts & { env: "production" | "preview"; status?: unknown }): string {
  const a = (k: string, v: string) => ` data-${k}="${escapeHtml(v)}"`;
  return `<div class="domain-panel"${a("company", opts.companyId)}${a("app", opts.app)}${a("env", opts.env)}${a("eligible", opts.eligible ? "1" : "0")}${a(
    "inactive",
    opts.inactive ? "1" : "0"
  )}${a("cf", opts.cloudflare ? "1" : "0")}${a("status", JSON.stringify(opts.status ?? null))}></div>`;
}

/** The panels of one app: "Your address" and "Preview address (optional)"
 *  (each can be left out). The browser's twin is DOMAIN_PANELS_CLIENT: the
 *  same HTML for the same input (scripts/check-dashboard.mjs). */
export function domainPanelsHTML(
  opts: DomainPanelOpts & { production?: unknown; preview?: unknown; showProduction?: boolean; showPreview?: boolean }
): string {
  const prod = opts.showProduction !== false;
  const prev = opts.showPreview !== false;
  return (
    (prod ? `<div class="dp-group"><div class="dp-title">Your address</div>${domainPanelHTML({ ...opts, env: "production", status: opts.production })}</div>` : "") +
    (prev ? `<div class="dp-group"><div class="dp-title">Preview address <span class="dp-muted">(optional)</span></div>${domainPanelHTML({ ...opts, env: "preview", status: opts.preview })}</div>` : "")
  );
}

/** Browser version of domainPanelsHTML (ES5; defines domainPanelsHTML). */
export const DOMAIN_PANELS_CLIENT = `
    function domainPanelEsc(v) {
      return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }
    function domainPanelHTML(o) {
      var a = function(k, v) { return ' data-' + k + '="' + domainPanelEsc(v) + '"'; };
      return '<div class="domain-panel"' + a('company', o.companyId) + a('app', o.app) + a('env', o.env) + a('eligible', o.eligible ? '1' : '0')
        + a('inactive', o.inactive ? '1' : '0') + a('cf', o.cloudflare ? '1' : '0') + a('status', JSON.stringify(o.status == null ? null : o.status)) + '></div>';
    }
    function domainPanelsHTML(o) {
      var base = { companyId: o.companyId, app: o.app, eligible: o.eligible, inactive: o.inactive, cloudflare: o.cloudflare };
      var withEnv = function(env, status) { var x = {}; for (var k in base) x[k] = base[k]; x.env = env; x.status = status; return x; };
      return (o.showProduction !== false ? '<div class="dp-group"><div class="dp-title">Your address</div>' + domainPanelHTML(withEnv('production', o.production)) + '</div>' : '')
        + (o.showPreview !== false ? '<div class="dp-group"><div class="dp-title">Preview address <span class="dp-muted">(optional)</span></div>' + domainPanelHTML(withEnv('preview', o.preview)) + '</div>' : '');
    }
`;

export const DOMAIN_PANEL_CSS = `
    .dp-group { margin: 6px 0 10px; }
    .dp-title { font-size: 12px; font-weight: 600; margin-bottom: 2px; }
    .dp-group .dp-muted, .domain-panel .dp-muted { color: var(--muted, #777); font-size: 12px; font-weight: normal; }
    .domain-panel { font-size: 13px; line-height: 1.5; }
    .domain-panel .dp-head { display: flex; justify-content: space-between; gap: 8px; align-items: center; }
    .domain-panel .dp-host { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
    .domain-panel .dp-muted { color: var(--muted, #777); font-size: 12px; }
    .domain-panel .dp-err { color: #c0392b; font-size: 12px; }
    .domain-panel .dp-ok { color: #1e8449; }
    .domain-panel .dp-link { font-size: 12px; color: inherit; cursor: pointer; text-decoration: underline; margin-right: 12px; background: none; border: 0; padding: 4px 0; font-family: inherit; }
    .domain-panel .dp-steps { display: flex; gap: 4px; margin: 8px 0 4px; flex-wrap: wrap; }
    .domain-panel .dp-step { flex: 1; min-width: 70px; text-align: center; font-size: 11px; padding: 3px 4px; border-radius: 10px; background: var(--line-soft, #eee); color: var(--muted, #777); }
    .domain-panel .dp-step.done { background: #d4edda; color: #155724; }
    .domain-panel .dp-step.now { background: #cce5ff; color: #004085; }
    .domain-panel .dp-box { border: 1px solid var(--line, #ddd); border-radius: 6px; padding: 8px 10px; margin: 8px 0; }
    .domain-panel .dp-box.dp-warn { border-color: #f0c36d; background: rgba(240,195,109,0.12); }
    .domain-panel .dp-rec { border: 1px solid var(--line, #ddd); border-radius: 6px; margin: 6px 0; }
    .domain-panel .dp-row { display: flex; gap: 8px; align-items: center; padding: 4px 8px; border-top: 1px solid var(--line-soft, #eee); flex-wrap: wrap; }
    .domain-panel .dp-row:first-child { border-top: 0; }
    .domain-panel .dp-label { width: 96px; flex: none; color: var(--muted, #777); font-size: 12px; }
    .domain-panel .dp-val { flex: 1; min-width: 0; font-family: ui-monospace, Menlo, monospace; font-size: 12px; word-break: break-all; }
    .domain-panel .dp-copy { flex: none; font-size: 11px; padding: 3px 8px; border: 1px solid var(--line, #ddd); border-radius: 4px; background: transparent; color: inherit; cursor: pointer; }
    .domain-panel .dp-note { padding: 4px 8px; font-size: 12px; color: var(--muted, #777); border-top: 1px solid var(--line-soft, #eee); }
    .domain-panel ul { margin: 4px 0 4px 18px; }
    .domain-panel ol { margin: 4px 0 4px 18px; }
    .domain-panel li { margin: 2px 0; }
    .domain-panel .dp-input { flex: 1; min-width: 0; padding: 7px 8px; font-size: 14px; border: 1px solid #ccc; border-radius: 4px; background: transparent; color: inherit; }
    .domain-panel .dp-btn { padding: 7px 14px; font-size: 13px; border: 0; border-radius: 4px; background: #111; color: #fff; cursor: pointer; font-family: inherit; }
    .domain-panel .dp-btn:disabled { opacity: 0.5; cursor: default; }
    .domain-panel .dp-btn-cf { background: #f38020; color: #fff; }
    .domain-panel .dp-btn-ghost { background: transparent; color: inherit; border: 1px solid var(--line, #ddd); }
    @media (prefers-color-scheme: dark) { .domain-panel .dp-btn { background: #e0e0e0; color: #111; } .domain-panel .dp-btn-cf { background: #f38020; color: #fff; } .domain-panel .dp-btn-ghost { background: transparent; color: inherit; } }
    @media (max-width: 480px) { .domain-panel .dp-label { width: 100%; } }
`;

/** Browser script: renderDomainPanel(state) and its wiring. Plain ES5 inside
 *  a template string (keep backslashes doubled). */
export const DOMAIN_PANEL_SCRIPT = `
(function() {
  var PANELS = {};
  var CF_MESSAGES = {
    done: 'Done: we added the records in Cloudflare. Now we wait for the padlock (usually a few minutes).',
    denied: 'Nothing was changed in Cloudflare.',
    expired: 'That took too long or the link was already used. Please try again.',
    zone_not_found: 'We could not find this domain in the Cloudflare account you picked. Sign in with the account that has it, or add the record by hand (steps below).',
    zone_not_active: 'This domain is added to your Cloudflare account but not active yet. Change your nameservers at your registrar (where you bought the domain) to the ones Cloudflare shows first, then try again. We did not change anything.',
    not_cloudflare: 'Your domain does not use Cloudflare\\'s nameservers, so Connect with Cloudflare does not work for it. Add the record by hand (steps below).',
    kept: 'We left your existing records alone and only added ours where nothing was in the way. Change the others in Cloudflare when you are ready (steps below).',
    token_failed: 'Cloudflare did not let us in. Please try again.',
    records_failed: 'Cloudflare did not accept the new record. Another record with the same name may be in the way. Remove it in Cloudflare and try again, or add the record by hand.',
    failed: 'Something went wrong with Cloudflare. Please try again, or add the record by hand.'
  };

  function e(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function api(p) { return '/api/company/' + encodeURIComponent(p.company) + '/domains/' + encodeURIComponent(p.app) + '/' + p.env; }
  function key(company, app, env) { return company + ':' + app + ':' + env; }
  function startUrl(p) { return '/api/domains/cloudflare/start?company=' + encodeURIComponent(p.company) + '&app=' + encodeURIComponent(p.app) + '&env=' + p.env; }
  /** The production panel of the same app (for the preview suggestion) */
  function prodOf(p) { return PANELS[key(p.company, p.app, 'production')]; }
  function previewSuggestion(p) {
    var prod = prodOf(p);
    var z = prod && prod.status && prod.status.zone;
    return p.env === 'preview' && z ? { hostname: 'preview.' + z, cloudflare: !!(p.cf && prod.status.provider && prod.status.provider.key === 'cloudflare') } : null;
  }

  function req(method, url, body) {
    return fetch(url, {
      method: method,
      credentials: 'include',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined
    }).then(function(r) { return r.json().catch(function() { return { error: 'Something went wrong.' }; }); });
  }

  function copyText(text, btn) {
    function done() { if (btn) { var t = btn.textContent; btn.textContent = 'Copied'; setTimeout(function() { btn.textContent = t; }, 1500); } }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function() { fallback(); });
    } else fallback();
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); done(); } catch (x) {}
      document.body.removeChild(ta);
    }
  }

  function when(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    return isNaN(d) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function recordTable(p, labels, rows) {
    return rows.map(function(r, i) {
      var id = p.id + '-' + p.seq++;
      p.copy[id + 't'] = r.type; p.copy[id + 'n'] = r.name; p.copy[id + 'v'] = r.value;
      var row = function(label, val, k) {
        return '<div class="dp-row"><span class="dp-label">' + e(label) + '</span><span class="dp-val">' + e(val) + '</span>'
          + '<button type="button" class="dp-copy" data-dp-copy="' + e(id + k) + '">Copy</button></div>';
      };
      return '<div class="dp-rec">' + row(labels.type, r.type, 't') + row(labels.name, r.name, 'n') + row(labels.value, r.value, 'v')
        + (r.note ? '<div class="dp-note">' + e(r.note) + '</div>' : '') + '</div>';
    }).join('');
  }

  function checkBox(c) {
    return '<div class="dp-box dp-warn">'
      + (c.weSee ? '<div><strong>We see:</strong> ' + e(c.weSee) + '</div>' : '')
      + (c.weNeed ? '<div><strong>We need:</strong> ' + e(c.weNeed) + '</div>' : '')
      + (c.fix ? '<div><strong>What to do:</strong> ' + e(c.fix) + '</div>' : '')
      + '</div>';
  }

  /** The one render function: the panel's HTML from its state. */
  function renderDomainPanel(p) {
    p.copy = {}; p.seq = 0;
    var d = p.status, html = '';
    if (p.notice) html += '<div class="dp-box' + (p.noticeBad ? ' dp-warn' : '') + '">' + e(p.notice) + ' <button type="button" class="dp-link" data-dp="dismiss">OK</button></div>';
    if (p.replace) html += renderReplace(p);
    if (!d) {
      if (!p.eligible) {
        return html + (p.inactive
          ? '<div class="dp-muted">Your own domain: available once this company is active.</div>'
          : '<div class="dp-muted">Your own domain: available on the Company plan. <a href="/pricing" style="color:inherit">See pricing</a></div>');
      }
      var preview = p.env === 'preview', sug = previewSuggestion(p);
      if (preview && sug && !p.formOpen) {
        return html + '<div class="dp-muted">An address that always shows the latest preview, before you put it live.</div>'
          + '<button type="button" class="dp-btn dp-btn-ghost" data-dp="suggest"' + (p.busy ? ' disabled' : '') + '>' + (p.busy ? 'Connecting…' : 'Use ' + e(sug.hostname) + (sug.cloudflare ? ' (with Cloudflare)' : '')) + '</button> '
          + '<button type="button" class="dp-link" data-dp="open">Another address</button>' + msg(p);
      }
      if (!p.formOpen) return html + '<button type="button" class="dp-link" data-dp="open">' + (preview ? 'Add a preview address' : 'Use your own domain') + '</button>' + msg(p);
      return html + '<div style="margin-bottom:6px">' + (preview ? 'Preview address' : 'Use your own domain') + '</div>'
        + '<div style="display:flex;gap:6px"><input class="dp-input" data-dp-input type="text" inputmode="url" placeholder="' + (preview ? 'preview.mybusiness.com' : 'mybusiness.com') + '" maxlength="253" autocomplete="off" autocapitalize="off" spellcheck="false" value="' + e(p.typed || '') + '">'
        + '<button type="button" class="dp-btn" data-dp="connect"' + (p.busy ? ' disabled' : '') + '>' + (p.busy ? 'Connecting…' : 'Connect') + '</button></div>'
        + '<div class="dp-muted" style="margin-top:4px">' + (preview
          ? 'For example preview.mybusiness.com. It shows the latest preview version.'
          : 'Type the domain you own. We use www (www.mybusiness.com), which works with every provider, and help you make it work without www too.')
        + ' <button type="button" class="dp-link" data-dp="close">Cancel</button></div>'
        + msg(p);
    }

    var g = d.guide;
    var badge = d.live ? '<span class="badge badge-completed" style="flex:none">Live ✓</span>'
      : '<span class="badge badge-' + (d.stage === 'ssl' ? 'in_progress' : 'todo') + '" style="flex:none">' + (d.stage === 'ssl' ? 'Almost there' : 'Waiting for record') + '</span>';
    html += '<div class="dp-head"><span class="dp-host">' + (d.live ? '<a href="https://' + e(d.hostname) + '" target="_blank" rel="noopener" class="item-link" style="display:inline">' + e(d.hostname) + '</a>' : e(d.hostname)) + '</span>' + badge + '</div>';

    if (!d.live) {
      var s1 = d.stage === 'record' ? 'now' : 'done', s2 = d.stage === 'ssl' ? 'now' : d.stage === 'live' ? 'done' : '';
      html += '<div class="dp-steps"><span class="dp-step ' + s1 + '">' + (s1 === 'done' ? 'Record found ✓' : 'Record') + '</span><span class="dp-step ' + s2 + '">Padlock</span><span class="dp-step">Live</span></div>';
      html += '<div>' + e(d.stageLabel) + '</div>';
      html += '<div class="dp-muted">' + (d.checkedAt ? 'Checked at ' + e(when(d.checkedAt)) + '. ' : '') + 'We keep checking while this page is open, and every 15 minutes otherwise. '
        + '<button type="button" class="dp-link" data-dp="check"' + (p.busy ? ' disabled' : '') + '>' + (p.busy ? 'Checking…' : 'Check now') + '</button></div>';
      if (d.releaseAt) html += '<div class="dp-box dp-warn">If it isn\\'t connected by ' + e(new Date(d.releaseAt).toLocaleDateString()) + ', we remove it from your company (you can add it again later).</div>';

      var failing = d.diagnosis && d.diagnosis.checks ? d.diagnosis.checks.filter(function(c) { return !c.ok; }) : [];
      if (d.stage === 'record' && failing.length) html += failing.map(checkBox).join('');

      var cfHere = p.cf && d.provider && d.provider.key === 'cloudflare' && d.stage === 'record';
      if (cfHere) {
        html += '<div class="dp-box"><div style="margin-bottom:6px">Your domain is at Cloudflare. We can add the record for you: sign in to Cloudflare and allow it once.</div>'
          + '<a class="dp-btn dp-btn-cf" style="display:inline-block;text-decoration:none" href="' + e(startUrl(p)) + '">Connect with Cloudflare</a>'
          + '<div class="dp-muted" style="margin-top:6px">We only add records for ' + e(d.hostname) + (d.bare && d.bare.possible ? ' and ' + e(d.bare.hostname) : '') + '. If something is there already, we ask first.</div>'
          + '<button type="button" class="dp-link" data-dp="manual">' + (p.manual ? 'Hide the steps' : 'Or do it yourself') + '</button></div>';
      }
      if (d.stage === 'record' && (!cfHere || p.manual)) {
        html += '<ol>'
          + '<li>Sign in at ' + e(g.provider.key === 'other' ? 'the company where you bought ' + g.zone : g.provider.name) + ' and open the DNS settings (DNS records) of ' + e(g.zone) + '.'
          + (g.provider.helpUrl ? ' <a href="' + e(g.provider.helpUrl) + '" target="_blank" rel="noopener" style="color:inherit">How (' + e(g.provider.key === 'other' ? 'help' : g.provider.name + ' help') + ')</a>' : '') + '</li>'
          + '<li>Add ' + (g.records.length > 1 ? 'these records' : 'this record') + ':' + recordTable(p, g.labels, g.records) + '</li>'
          + '</ol>'
          + '<div class="dp-muted">Good to know:</div><ul class="dp-muted">' + g.tips.map(function(t) { return '<li>' + e(t) + '</li>'; }).join('') + '</ul>';
      }
    }

    // The bare domain (without www)
    if (d.bare && d.bare.possible && g.apex) {
      var a = g.apex;
      if (d.bare.added) {
        var ac = d.diagnosis && d.diagnosis.apex;
        html += '<div style="margin-top:6px">' + e(a.hostname) + ': ' + (d.bare.live ? '<span class="dp-ok">sends visitors to ' + e(d.hostname) + ' ✓</span>'
          : (ac && ac.check && ac.check.ok ? 'record found, securing the connection…' : 'waiting for its record')) + '</div>';
        if (!d.bare.live && ac && ac.check && !ac.check.ok) {
          html += checkBox(ac.check) + recordTable(p, g.labels, a.records);
        }
        html += '<button type="button" class="dp-link" data-dp="bare-remove">Stop using ' + e(a.hostname) + '</button>';
      } else if (p.bareOpen || (!d.live && d.stage === 'record' && !(p.cf && d.provider.key === 'cloudflare' && !p.manual))) {
        html += '<div class="dp-box"><div><strong>Without www (' + e(a.hostname) + ')</strong></div><div>' + e(a.text) + '</div>';
        if (a.records.length) {
          html += recordTable(p, g.labels, a.records)
            + '<button type="button" class="dp-btn dp-btn-ghost" data-dp="bare-add"' + (p.busy ? ' disabled' : '') + '>I added it: connect ' + e(a.hostname) + '</button>';
        }
        html += '</div>';
      } else {
        html += '<button type="button" class="dp-link" data-dp="bare-open">Also make ' + e(a.hostname) + ' (without www) work</button>';
      }
    }

    // Share the steps
    if (!d.live) {
      if (p.share) {
        html += '<div class="dp-box"><div>Send this link to whoever manages your domain. It shows only the steps for ' + e(d.hostname) + '.</div>'
          + '<div class="dp-rec"><div class="dp-row"><span class="dp-val">' + e(p.share.url) + '</span><button type="button" class="dp-copy" data-dp-copy="share-url">Copy link</button></div></div>'
          + '<button type="button" class="dp-copy" data-dp-copy="share-text">Copy the steps as text</button></div>';
        p.copy['share-url'] = p.share.url; p.copy['share-text'] = p.share.text;
      } else {
        html += '<button type="button" class="dp-link" data-dp="share">Send these steps to whoever manages your domain</button>';
      }
    }
    html += '<button type="button" class="dp-link" data-dp="remove">Remove</button>';
    return html + msg(p);
  }

  function renderReplace(p) {
    var r = p.replace;
    if (!r.info) return '<div class="dp-box">Loading what Cloudflare has…</div>';
    var list = r.info.conflicts.map(function(c) {
      return '<li>' + e(c.name) + (c.type === 'CNAME' ? ' now points to ' + e(c.content) : ' now has the address ' + e(c.content)) + '</li>';
    }).join('');
    return '<div class="dp-box dp-warn"><div>Cloudflare already has records for these addresses:</div><ul>' + list + '</ul>'
      + '<div>Replace them with your OpenPolsia website? The old website stops showing on these addresses. Email is not affected.</div>'
      + '<div style="margin-top:6px;display:flex;gap:8px;flex-wrap:wrap"><button type="button" class="dp-btn" data-dp="replace-yes"' + (p.busy ? ' disabled' : '') + '>Replace</button>'
      + '<button type="button" class="dp-btn dp-btn-ghost" data-dp="replace-no"' + (p.busy ? ' disabled' : '') + '>Keep them</button></div>'
      + '<div class="dp-muted">This question expires after 10 minutes.</div></div>';
  }

  function msg(p) { return p.msg ? '<div class="dp-err">' + e(p.msg) + '</div>' : ''; }

  function paint(p) {
    if (!p.el || !document.body.contains(p.el)) return;
    var input = p.el.querySelector('[data-dp-input]');
    if (input) p.typed = input.value;
    p.el.innerHTML = renderDomainPanel(p);
    var again = p.el.querySelector('[data-dp-input]');
    if (again && p.focus) { again.focus(); p.focus = false; }
  }

  function setStatus(p, data) {
    if (typeof data.eligible === 'boolean') p.eligible = data.eligible;
    if (typeof data.cloudflare === 'boolean') p.cf = data.cloudflare;
    if ('domain' in data) p.status = data.domain || null;
    schedule(p);
    // The preview panel suggests preview.<this domain>: repaint it
    if (p.env === 'production') { var pv = PANELS[key(p.company, p.app, 'preview')]; if (pv && !pv.status) paint(pv); }
  }

  function refresh(p, force) {
    if (p.inflight) return;
    p.inflight = true;
    if (force) { p.busy = true; paint(p); }
    req('GET', api(p) + '/status' + (force ? '?force=1' : '')).then(function(data) {
      p.inflight = false; p.busy = false;
      if (data.error) p.msg = data.error; else { p.msg = ''; setStatus(p, data); }
      paint(p);
    }, function() { p.inflight = false; p.busy = false; paint(p); schedule(p); });
  }

  function needsPolling(p) {
    var d = p.status;
    return !!d && (!d.live || (d.bare && d.bare.added && !d.bare.live));
  }

  function schedule(p) {
    clearTimeout(p.timer);
    if (!needsPolling(p)) { p.pollStart = 0; return; }
    if (!p.pollStart) p.pollStart = Date.now();
    var wait = Date.now() - p.pollStart < 10 * 60000 ? 30000 : 60000;
    p.timer = setTimeout(function() {
      if (!document.body.contains(p.el)) return;
      if (document.hidden) { schedule(p); return; }
      refresh(p, false);
    }, wait);
  }

  function act(p, what, btn) {
    if (what === 'open') { p.formOpen = true; p.msg = ''; p.focus = true; return paint(p); }
    if (what === 'close') { p.formOpen = false; p.msg = ''; return paint(p); }
    if (what === 'dismiss') { p.notice = ''; return paint(p); }
    if (what === 'manual') { p.manual = !p.manual; return paint(p); }
    if (what === 'bare-open') { p.bareOpen = true; return paint(p); }
    if (what === 'check') return refresh(p, true);
    var run = function(method, url, body, after) {
      p.busy = true; p.msg = ''; paint(p);
      req(method, url, body).then(function(data) {
        p.busy = false;
        if (data.error) p.msg = data.error; else after(data);
        paint(p);
      }, function() { p.busy = false; p.msg = 'Something went wrong. Please try again.'; paint(p); });
    };
    if (what === 'connect') {
      var input = p.el.querySelector('[data-dp-input]');
      var v = input ? input.value.trim() : '';
      if (!v) { p.msg = 'Type your domain, for example mybusiness.com.'; return paint(p); }
      return run('POST', api(p) + '/connect', { hostname: v }, function(data) { p.formOpen = false; p.typed = ''; setStatus(p, data); });
    }
    if (what === 'suggest') {
      // One click: preview.<their domain>; at Cloudflare straight on to its sign-in (a single CNAME)
      var sug = previewSuggestion(p);
      if (!sug) return;
      return run('POST', api(p) + '/connect', { hostname: sug.hostname }, function(data) {
        setStatus(p, data);
        if (sug.cloudflare && data.domain && !data.domain.live && data.cloudflare) location.href = startUrl(p);
      });
    }
    if (what === 'remove') {
      if (!p.status || !confirm('Remove ' + p.status.hostname + '? ' + (p.env === 'preview' ? 'The preview keeps working on its openpolsia.com address.' : 'Your website stays on its openpolsia.com address.'))) return;
      return run('DELETE', api(p), null, function(data) { p.share = null; p.bareOpen = false; setStatus(p, data); });
    }
    if (what === 'bare-add') return run('POST', api(p) + '/bare', null, function(data) { setStatus(p, data); });
    if (what === 'bare-remove') {
      if (!confirm('Stop using ' + (p.status && p.status.bare.hostname) + '? Visitors who type it without www won\\'t arrive anymore.')) return;
      return run('DELETE', api(p) + '/bare', null, function(data) { p.bareOpen = false; setStatus(p, data); });
    }
    if (what === 'share') return run('POST', api(p) + '/share', null, function(data) { p.share = { url: data.url, text: data.text }; });
    if (what === 'replace-yes' || what === 'replace-no') {
      var state = p.replace && p.replace.state;
      return run('POST', '/api/domains/cloudflare/replace', { state: state, replace: what === 'replace-yes' }, function(data) {
        p.replace = null;
        p.notice = CF_MESSAGES[data.result] || CF_MESSAGES.failed;
        p.noticeBad = data.result !== 'done' && data.result !== 'denied' && data.result !== 'kept';
        refresh(p, false);
      });
    }
  }

  function bind(el) {
    var company = el.getAttribute('data-company') || '', app = el.getAttribute('data-app') || 'site';
    var env = el.getAttribute('data-env') === 'preview' ? 'preview' : 'production';
    var k = key(company, app, env), p = PANELS[k], first = !p;
    if (!p) {
      var st = null;
      try { st = JSON.parse(el.getAttribute('data-status') || 'null'); } catch (x) {}
      p = PANELS[k] = { id: 'dp' + Object.keys(PANELS).length, company: company, app: app, env: env, status: st, copy: {}, seq: 0 };
    }
    p.el = el;
    p.eligible = el.getAttribute('data-eligible') === '1';
    p.inactive = el.getAttribute('data-inactive') === '1';
    if (first) p.cf = el.getAttribute('data-cf') === '1';
    el.setAttribute('data-dp-bound', '1');
    if (!el.getAttribute('data-dp-listen')) {
      el.setAttribute('data-dp-listen', '1');
      el.addEventListener('click', function(ev) {
        var t = ev.target.closest ? ev.target.closest('[data-dp],[data-dp-copy]') : null;
        if (!t || !el.contains(t)) return;
        var c = t.getAttribute('data-dp-copy');
        if (c) return copyText(p.copy[c] || '', t);
        act(p, t.getAttribute('data-dp'), t);
      });
      // What's typed survives a re-render of the card (refreshDashboard)
      el.addEventListener('input', function(ev) { if (ev.target.hasAttribute && ev.target.hasAttribute('data-dp-input')) p.typed = ev.target.value; });
      el.addEventListener('keydown', function(ev) { if (ev.key === 'Enter' && ev.target.hasAttribute && ev.target.hasAttribute('data-dp-input')) act(p, 'connect'); });
    }
    paint(p);
    if (first) {
      takeCfResult(p);
      if (p.eligible || p.status) refresh(p, false);
    } else schedule(p);
  }

  // Back from "Connect with Cloudflare": ?domain_cf=<code>&app=<app>&env=<env>[&state=]
  function takeCfResult(p) {
    var q = new URLSearchParams(location.search);
    var code = q.get('domain_cf');
    if (!code || (q.get('app') || 'site') !== p.app || (q.get('env') || 'production') !== p.env) return;
    if (code === 'replace' && q.get('state')) {
      p.replace = { state: q.get('state'), info: null };
      req('GET', '/api/domains/cloudflare/replace?state=' + encodeURIComponent(q.get('state'))).then(function(data) {
        if (data.error || !data.conflicts) { p.replace = null; p.notice = CF_MESSAGES.expired; p.noticeBad = true; }
        else p.replace.info = data;
        paint(p);
      });
    } else {
      p.notice = CF_MESSAGES[code] || CF_MESSAGES.failed;
      p.noticeBad = code !== 'done' && code !== 'denied' && code !== 'kept';
    }
    q.delete('domain_cf'); q.delete('state'); q.delete('app'); q.delete('env');
    var rest = q.toString();
    try { history.replaceState(null, '', location.pathname + (rest ? '?' + rest : '') + location.hash); } catch (x) {}
  }

  function scan(root) {
    var els = (root || document).querySelectorAll ? (root || document).querySelectorAll('.domain-panel:not([data-dp-bound])') : [];
    for (var i = 0; i < els.length; i++) bind(els[i]);
  }

  window.renderDomainPanel = renderDomainPanel;
  window.refreshDomainPanel = function(company, app, env) { var p = PANELS[key(company, app || 'site', env || 'production')]; if (p) refresh(p, false); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function() { scan(); });
  else scan();
  if (window.MutationObserver) new MutationObserver(function() { scan(); }).observe(document.documentElement, { childList: true, subtree: true });
})();
`;
