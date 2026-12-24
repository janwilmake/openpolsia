// The own-domain panels of the domain page (/dashboard/:slug/domain?app=, see
// domain-page.ts): "Your address" (production: www with the bare domain,
// or for a domain bought here the bare domain with www) and "Preview address (optional)" (e.g. preview.example.com, the
// latest preview version). The dashboard's app card only shows one line per
// domain (apps-card.ts) and links here. Its styles use the dashboard's
// tokens (account-pages.ts DASHBOARD_CSS: --ink, --forest, --rule...).
//
// domainPanelHTML() renders a container with the data the browser needs;
// DOMAIN_PANEL_SCRIPT (with DOMAIN_PANEL_CSS) renders every .domain-panel on
// the page with one function (renderDomainPanel). Panels are keyed by
// (company, app, env).
//
// What a panel does: connect (www by default, the bare domain with it; the
// other way round for a domain bought here: domain-setup.ts bareIsMain), the
// short steps for the founder's DNS provider with the records in one table
// (copy buttons), "Connect with Cloudflare" when the domain is there (not
// for a domain bought or moved here: its DNS is in our account), live
// checks every 30 s (60 s after 10 minutes) while it isn't live, one line
// per problem, the share link, remove, and after Connect with Cloudflare the
// replace question or Cloudflare's own words with "Try again" (the token
// waits on the server, so no new sign-in; else a new sign-in). Names a
// Worker has: one line, remove the Worker's custom domain in Cloudflare,
// then Try again (we never change a Worker). One Try again at a time (the
// state is single use). All text from the server (DNS answers and
// Cloudflare's errors included) is escaped.
//
// A new address starts with ticks, each on its own: example.com,
// www.example.com, preview.example.com, hello@example.com (website page
// only) and *.example.com (any subdomain: the AI puts apps there itself).
// The records of the ticked names are in one table (the website address's;
// the preview panel and "*" then point there) with one Connect with
// Cloudflare for all. "*" has its own small panel (.wildcard-panel): its
// state, its record when it isn't in that table, and a tick for the
// domains of this app that don't have it.
//
// API (src/domain-routes.ts): /api/company/:id/domains/:app/:env/{status,connect,bare,share},
// /api/company/:id/domains/:app/setup, /api/company/:id/wildcard/:zone,
// /api/domains/cloudflare/{start,pending,replace,retry}.

import { escapeHtml } from "../../../platform/types";
import { TABLE_STEP } from "../domain-guide";

export interface DomainPanelOpts {
  companyId: string;
  app: string;
  /** "Connect with Cloudflare" may be shown (see cloudflareConnectAvailable) */
  cloudflare?: boolean;
  /** Ticks offered for a new address (bare, www, preview, email, wildcard) */
  ticks?: string[];
  /** The company's domains bought or moved here: their DNS is in our account,
   *  so never Connect with Cloudflare (a preview's record we make ourselves) */
  here?: string[];
}

/** The container of one panel. `status` is the server's DomainStatus (or
 *  null); the browser fetches a fresh one right away. */
export function domainPanelHTML(opts: DomainPanelOpts & { env: "production" | "preview"; status?: unknown }): string {
  const a = (k: string, v: string) => ` data-${k}="${escapeHtml(v)}"`;
  return `<div class="domain-panel"${a("company", opts.companyId)}${a("app", opts.app)}${a("env", opts.env)}${a("cf", opts.cloudflare ? "1" : "0")}${a("ticks", (opts.ticks || []).join(","))}${a("here", (opts.here || []).join(","))}${a("status", JSON.stringify(opts.status ?? null))}></div>`;
}

/** The "*" panel: the company's "*" (WildcardStatus[], domain-wildcard.ts)
 *  and the zones of this app's addresses that could have one. */
export function wildcardPanelHTML(opts: DomainPanelOpts & { status: unknown[]; offer: string[] }): string {
  const a = (k: string, v: string) => ` data-${k}="${escapeHtml(v)}"`;
  // Also a .domain-panel for its styles, marked bound so it isn't taken for an address panel
  return `<div class="domain-panel wildcard-panel" data-dp-bound="1"${a("company", opts.companyId)}${a("app", opts.app)}${a("cf", opts.cloudflare ? "1" : "0")}${a("here", (opts.here || []).join(","))}${a(
    "status",
    JSON.stringify(opts.status)
  )}${a("offer", JSON.stringify(opts.offer))}></div>`;
}

/** A zone of the company in our accounts and its catch-all (domain-catchall.ts) */
export interface CatchallRowView {
  zone: string;
  /** The app every subdomain goes to now, or null */
  app: string | null;
  live: boolean;
  problem?: string;
  /** A domain bought here: "renews 2027-03-01" or "ends 2027-03-01" */
  renews?: string;
}

/** "All subdomains": one row per domain bought or moved here, *.zone to
 *  this app or another, with one button. Server-rendered; the clicks are
 *  DOMAIN_PANEL_SCRIPT's ([data-ca]). */
export function catchallPanelHTML(opts: { companyId: string; app: string; rows: CatchallRowView[] }): string {
  const e = (v: unknown) => escapeHtml(String(v == null ? "" : v));
  const rows = opts.rows
    .map((r) => {
      const here = r.app === opts.app;
      const to = r.app === null ? "" : here ? "this app" : r.app;
      const pill = r.app === null ? "" : `<span class="dp-pill dp-pill-${r.live ? "live" : "setting_up"}">${r.live ? "Live" : "Setting up"}</span>`;
      const button = here
        ? `<button type="button" class="dp-b" data-ca="remove" data-zone="${e(r.zone)}">Remove</button>`
        : `<button type="button" class="dp-b" data-ca="set" data-zone="${e(r.zone)}">${r.app === null ? "Send here" : "Send here instead"}</button>`;
      return `<div class="dp-head ca-row"><span class="dp-host">*.${e(r.zone)}</span>${to ? `<span class="dp-muted">→ ${e(to)}</span>` : ""}${pill}${r.renews ? `<span class="dp-muted">${e(r.renews)}</span>` : ""}${button}${!r.live && r.problem && r.app !== null ? `<div class="dp-err">${e(r.problem)}</div>` : ""}</div>`;
    })
    .join("");
  return `<div class="domain-panel catchall-panel" data-dp-bound="1" data-company="${e(opts.companyId)}" data-app="${e(opts.app)}">${rows}<div class="dp-err ca-msg"></div></div>`;
}

export const DOMAIN_PANEL_CSS = `
    .domain-panel { font-size: 14px; line-height: 1.5; min-width: 0; }
    .domain-panel .dp-head { display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: center; margin-bottom: 2px; min-width: 0; }
    .domain-panel .dp-host { font-weight: 600; font-size: 16px; overflow-wrap: anywhere; min-width: 0; }
    .domain-panel .dp-host a { color: inherit; text-decoration: none; }
    .domain-panel .dp-host a:hover { text-decoration: underline; }
    .domain-panel .dp-muted { color: var(--muted); font-size: 13px; }
    .domain-panel .dp-err { color: var(--bad); font-size: 13px; margin-top: 4px; overflow-wrap: anywhere; }
    .domain-panel .dp-ok { color: var(--ok); }
    .domain-panel .dp-line { margin: 4px 0; overflow-wrap: anywhere; }
    .domain-panel .dp-problem { margin: 8px 0; padding: 7px 12px; border: 1px solid var(--warn-line); background: var(--warn); border-radius: 10px; overflow-wrap: anywhere; }
    .domain-panel .dp-link { font-size: 13px; color: inherit; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; background: none; border: 0; border-radius: 0; padding: 2px 0; font-family: inherit; font-weight: 400; margin-right: 14px; white-space: normal; }
    .domain-panel .dp-link:disabled { opacity: 0.5; cursor: default; }
    .domain-panel .dp-b { font: 600 13px var(--sans); border-radius: 999px; padding: 5px 12px; border: 1px solid var(--line); background: transparent; color: inherit; cursor: pointer; white-space: nowrap; }
    .domain-panel .dp-b:hover { border-color: var(--muted); }
    .domain-panel .dp-b:disabled { opacity: 0.5; cursor: default; }
    .domain-panel .dp-box { border: 1px solid var(--line); border-radius: 10px; padding: 10px 12px; margin: 10px 0; overflow-wrap: anywhere; }
    .domain-panel .dp-box.dp-warn { border-color: var(--warn-line); background: var(--warn); }
    .domain-panel .dp-actions { display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: center; margin-top: 8px; }
    .domain-panel ol { margin: 10px 0 6px 20px; padding: 0; }
    .domain-panel li { margin: 6px 0; overflow-wrap: anywhere; }
    .domain-panel ul { margin: 4px 0 4px 18px; }
    .domain-panel .dp-table-wrap { margin: 8px 0; border: 1px solid var(--line); border-radius: 10px; overflow: hidden; }
    .domain-panel .dp-table { border-collapse: collapse; width: 100%; font-size: 13px; table-layout: auto; }
    .domain-panel .dp-table th { text-align: left; font-weight: 600; color: var(--muted); font-size: 12px; padding: 6px 10px; border-bottom: 1px solid var(--line); white-space: nowrap; }
    .domain-panel .dp-table td { padding: 6px 10px; border-top: 1px solid var(--line-soft); vertical-align: top; }
    .domain-panel .dp-table tr:first-child td { border-top: 0; }
    .domain-panel .dp-table code { font-family: ui-monospace, Menlo, monospace; font-size: 12.5px; word-break: break-all; }
    .domain-panel .dp-table .dp-note-row td { color: var(--muted); font-size: 12px; border-top: 0; padding-top: 0; }
    .domain-panel .dp-cell { display: flex; align-items: flex-start; gap: 6px; }
    .domain-panel .dp-cell code { flex: 0 1 auto; min-width: 0; }
    .domain-panel .dp-table td[data-l]:first-child { white-space: nowrap; }
    .domain-panel .dp-copy { flex: none; font: 600 11.5px var(--sans); padding: 1px 8px; border: 1px solid var(--line); border-radius: 999px; background: transparent; color: inherit; cursor: pointer; white-space: nowrap; }
    .domain-panel .dp-copy:hover { border-color: var(--muted); }
    .domain-panel .dp-form { display: flex; gap: 8px; }
    .domain-panel .dp-input { flex: 1; min-width: 0; padding: 8px 12px; font-size: 15px; border: 1px solid var(--line); border-radius: 10px; background: var(--bg); color: inherit; font-family: inherit; }
    .domain-panel .dp-btn { display: inline-block; max-width: 100%; padding: 8px 16px; font: 600 14px var(--sans); border: 0; border-radius: 999px; background: var(--fg); color: var(--bg); cursor: pointer; text-decoration: none; overflow-wrap: anywhere; }
    .domain-panel .dp-form .dp-btn { white-space: nowrap; }
    .domain-panel .dp-btn:disabled { opacity: 0.5; cursor: default; }
    .domain-panel .dp-btn-cf { background: #f38020; color: #fff; }
    .domain-panel .dp-btn-ghost { background: transparent; color: inherit; border: 1px solid var(--line); }
    .domain-panel .dp-pill { display: inline-block; padding: 2px 9px; border-radius: 999px; font-size: 11.5px; font-weight: 600; letter-spacing: .2px; white-space: nowrap; }
    .dp-pill-live { background: var(--forest); color: var(--paper); }
    .dp-pill-setting_up { background: var(--rule); color: var(--ink); }
    .dp-pill-action { background: var(--amber); color: var(--paper); }
    .domain-panel .dp-foot { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 12px; }
    .domain-panel .dp-ticks { display: flex; flex-wrap: wrap; gap: 4px 16px; margin-top: 8px; }
    .domain-panel .dp-ticks label { display: inline-flex; gap: 6px; align-items: center; cursor: pointer; overflow-wrap: anywhere; }
    .wildcard-panel .wc-one + .wc-one { margin-top: 14px; }
    .catchall-panel .ca-row { padding: 8px 0; margin: 0; border-top: 1px solid var(--line); }
    .catchall-panel .ca-row:first-child { border-top: 0; padding-top: 0; }
    .catchall-panel .ca-row .dp-b { margin-left: auto; }
    .catchall-panel .ca-row .dp-err { flex-basis: 100%; margin-top: 0; }
    @media (max-width: 560px) {
      .domain-panel ol { margin-left: 18px; }
      .domain-panel .dp-table thead { display: none; }
      .domain-panel .dp-table, .domain-panel .dp-table tbody, .domain-panel .dp-table tr, .domain-panel .dp-table td { display: block; width: 100%; }
      .domain-panel .dp-table tr { padding: 6px 10px; border-top: 1px solid var(--line); }
      .domain-panel .dp-table tr:first-child, .domain-panel .dp-table tr.dp-note-row { border-top: 0; }
      .domain-panel .dp-table tr.dp-note-row { padding-top: 0; }
      .domain-panel .dp-table td, .domain-panel .dp-table .dp-note-row td { padding: 2px 0; border: 0; }
      .domain-panel .dp-table td[data-l] { display: flex; gap: 8px; align-items: baseline; }
      .domain-panel .dp-table td[data-l]::before { content: attr(data-l); flex: none; width: 64px; color: var(--muted); font-size: 12px; }
      .domain-panel .dp-table td[data-l] .dp-cell { flex: 1 1 auto; min-width: 0; }
      .domain-panel .dp-copy { padding: 3px 10px; }
    }
`;

/** Browser script: renderDomainPanel(state) and its wiring. Plain ES5 inside
 *  a template string (keep backslashes doubled). */
export const DOMAIN_PANEL_SCRIPT = `
(function() {
  var PANELS = {};
  var TABLE_STEP = ${TABLE_STEP};
  var PILLS = { live: 'Live', setting_up: 'Setting up', action: 'Needs action' };

  function e(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function api(p) { return '/api/company/' + encodeURIComponent(p.company) + '/domains/' + encodeURIComponent(p.app) + '/' + p.env; }
  function key(company, app, env) { return company + ':' + app + ':' + env; }
  function startUrl(p) { return '/api/domains/cloudflare/start?company=' + encodeURIComponent(p.company) + '&app=' + encodeURIComponent(p.app) + '&env=' + p.env; }
  /** The zone's DNS is in our account (bought or moved here) */
  function isHere(p, zone) { return !!zone && (p.here || []).indexOf(zone) >= 0; }
  /** The production panel of the same app (for the preview suggestion) */
  function prodOf(p) { return PANELS[key(p.company, p.app, 'production')]; }
  function previewSuggestion(p) {
    var prod = prodOf(p);
    var z = prod && prod.status && prod.status.zone;
    return p.env === 'preview' && z ? { hostname: 'preview.' + z, cloudflare: !!(p.cf && prod.status.provider && prod.status.provider.key === 'cloudflare' && !isHere(p, z)) } : null;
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

  function pill(badge) {
    var b = PILLS[badge] ? badge : 'action';
    return '<span class="dp-pill dp-pill-' + b + '">' + PILLS[b] + '</span>';
  }

  function copyBtn(p, value) {
    var id = p.id + '-' + p.seq++;
    p.copy[id] = value;
    return '<button type="button" class="dp-copy" data-dp-copy="' + e(id) + '">Copy</button>';
  }

  /** One cell of a record: its label (shown on a phone, where the table
   *  stacks), the value and its Copy button */
  function cell(p, label, value) {
    return '<td data-l="' + e(label) + '"><span class="dp-cell"><code>' + e(value) + '</code>' + copyBtn(p, value) + '</span></td>';
  }
  /** The records to add, in one small table (Type / Name / Target / Proxy) */
  function recordTable(p, g) {
    var rows = g.table || g.records || [];
    var cols = g.proxy ? 4 : 3;
    var head = '<tr><th>' + e(g.labels.type) + '</th><th>' + e(g.labels.name) + '</th><th>' + e(g.labels.value) + '</th>' + (g.proxy ? '<th>Proxy</th>' : '') + '</tr>';
    var body = rows.map(function(r) {
      return '<tr><td data-l="' + e(g.labels.type) + '">' + e(r.type) + '</td>' + cell(p, g.labels.name, r.name) + cell(p, g.labels.value, r.value)
        + (g.proxy ? '<td data-l="Proxy">DNS only</td>' : '') + '</tr>'
        + (r.note ? '<tr class="dp-note-row"><td colspan="' + cols + '">' + e(r.note) + '</td></tr>' : '');
    }).join('');
    return '<div class="dp-table-wrap"><table class="dp-table"><thead>' + head + '</thead><tbody>' + body + '</tbody></table></div>';
  }

  function stepsHTML(p, g) {
    return '<ol>' + (g.steps || []).map(function(s, i) {
      var li = e(s);
      if (i === 0 && g.provider.helpUrl) li += ' <a href="' + e(g.provider.helpUrl) + '" target="_blank" rel="noopener" style="color:inherit">' + e(g.provider.key === 'other' ? 'Help' : g.provider.name + ' help') + '</a>';
      if (i === TABLE_STEP) li += recordTable(p, g);
      return '<li>' + li + '</li>';
    }).join('') + '</ol>';
  }

  /** A move without downtime (domain-move.ts): step 1 the records, with what
   *  DNS shows; step 2 the switch */
  function moveHTML(p, d) {
    var m = d.move, g = d.guide || {}, lab = g.labels || { type: 'Type', name: 'Name', value: 'Value' };
    var tbl = function(rows, seenCol) {
      return '<div class="dp-table-wrap"><table class="dp-table"><thead><tr><th>' + e(lab.type) + '</th><th>' + e(lab.name) + '</th><th>' + e(lab.value) + '</th>' + (g.proxy ? '<th>Proxy</th>' : '') + (seenCol ? '<th></th>' : '') + '</tr></thead><tbody>'
        + rows.map(function(r) {
          return '<tr><td data-l="' + e(lab.type) + '">' + e(r.type) + '</td>' + cell(p, lab.name, r.name) + cell(p, lab.value, r.value)
            + (g.proxy ? '<td data-l="Proxy">DNS only</td>' : '') + (seenCol ? '<td data-l="DNS">' + (r.seen ? '<span class="dp-ok">Seen ✓</span>' : '<span class="dp-muted">Not seen</span>') + '</td>' : '') + '</tr>';
        }).join('') + '</tbody></table></div>';
    };
    var one = m.step === 'records';
    var ready = 'Padlock: ' + (m.certReady ? '<span class="dp-ok">ready ✓</span>' : 'being made') + (m.cloudflareDns ? '' : ' · Address: ' + (m.hostReady ? '<span class="dp-ok">ready ✓</span>' : 'waiting'));
    return '<ol>'
      + '<li' + (one ? '' : ' class="dp-muted"') + '>Add ' + (m.records.length > 1 ? 'these records' : 'this record') + '. Your site stays up.' + (m.records.length ? tbl(m.records, true) : '<div class="dp-muted">Cloudflare is preparing them: a minute.</div>') + '<div class="dp-line">' + ready + '</div>' + (one ? '<div class="dp-muted">Nothing to keep up? Skip to step 2.</div>' : '') + '</li>'
      + '<li' + (one ? ' class="dp-muted"' : '') + '>' + (one ? 'Then change ' : 'Now change ') + (m.changes.length > 1 ? 'these records' : 'the record') + ' to ours. '
      + (m.cloudflareDns ? 'Keep this page open: live within seconds.' : 'Live at once.') + tbl(m.changes, false) + '</li></ol>';
  }

  /** What went wrong, one line each (nothing when the record just isn't there yet) */
  function problems(d) {
    var list = d.diagnosis && d.diagnosis.checks ? d.diagnosis.checks.filter(function(c) { return !c.ok && c.line; }) : [];
    return list.map(function(c) { return '<div class="dp-problem">' + e(c.line) + '</div>'; }).join('');
  }

  // --- After "Connect with Cloudflare": the words for each result ---
  function plural(names) { return names.length > 1 ? names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1] + ' are' : names[0] + ' is'; }
  function joined(names) { return names.length > 1 ? names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1] : names[0]; }
  /** { text, bad, again: 'retry' (same token) | 'restart' (new sign-in) | '' } */
  function cfWords(p, n) {
    var d = p.status || {}, host = d.hostname || 'your domain', bare = d.bare && d.bare.hostname;
    var again = n.state ? 'retry' : 'restart';
    var locked = (n.locked || []).filter(function(x) { return typeof x === 'string' && x; });
    if (!locked.length) locked = [n.code === 'worker_bare' ? (bare || 'the domain without www') : host];
    switch (n.code) {
      case 'worker_domain':
      case 'worker_bare':
        return { text: (n.code === 'worker_bare' ? 'Done for ' + host + '. ' : '') + 'Remove the Worker\\'s custom domain ' + joined(locked) + ' in Cloudflare, then Try again.', bad: true, again: again };
      case 'done': return { text: 'Done: the records are in Cloudflare. Now the padlock, usually a few minutes.', bad: false, again: '' };
      case 'kept': return { text: 'We left your existing records alone and only added ours where nothing was in the way.', bad: false, again: '' };
      case 'denied': return { text: 'Nothing was changed in Cloudflare.', bad: false, again: '' };
      case 'cert_wait': return { text: 'The padlock is still being made. Replace again in a minute.', bad: false, again: '' };
      case 'bare_failed':
        return { text: 'Done for ' + host + '. Cloudflare refused the record for ' + (n.name || bare || 'the domain without www') + (n.error ? ': "' + n.error + '"' : '.') + ' Fix that in Cloudflare, then click Try again to use it too.', bad: true, again: again };
      case 'records_failed':
        return { text: 'Cloudflare refused the change' + (n.error ? ': "' + n.error + '"' : '.') + ' Fix that in Cloudflare (or add the records by hand), then click Try again.', bad: true, again: again };
      case 'zone_not_found': return { text: 'This domain is not in the Cloudflare account you picked. Try again with the account that has it, or add the records by hand.', bad: true, again: 'restart' };
      case 'zone_not_active': return { text: 'This domain is in your Cloudflare account but not active yet: change its nameservers at your registrar to the ones Cloudflare shows, then try again. Nothing was changed.', bad: true, again: 'restart' };
      case 'not_cloudflare': return { text: 'Your domain does not use Cloudflare\\'s nameservers, so Connect with Cloudflare does not work for it. Add the records by hand.', bad: true, again: '' };
      case 'token_failed': return { text: 'Cloudflare did not let us in.', bad: true, again: 'restart' };
      case 'expired': return { text: 'That took too long or the link was already used.', bad: true, again: 'restart' };
      default: return { text: n.error ? 'Cloudflare said: "' + n.error + '"' : 'Something went wrong with Cloudflare.', bad: true, again: again };
    }
  }

  function noticeBox(p) {
    var w = cfWords(p, p.notice);
    return '<div class="dp-box' + (w.bad ? ' dp-warn' : '') + '">' + e(w.text)
      + '<div class="dp-actions">' + (w.again ? '<button type="button" class="dp-btn" data-dp="cf-again"' + (p.busy ? ' disabled' : '') + '>' + (p.busy ? 'Trying…' : 'Try again') + '</button>' : '')
      + '<button type="button" class="dp-link" data-dp="dismiss">OK</button></div></div>';
  }

  function renderReplace(p) {
    var r = p.replace;
    if (!r.info) return '<div class="dp-box">Loading what Cloudflare has…</div>';
    if (!(r.info.conflicts || []).length && p.status && p.status.move) {
      return '<div class="dp-box">The padlock is being made. Then we switch, without downtime.'
        + '<div class="dp-actions"><button type="button" class="dp-btn" data-dp="replace-yes"' + (p.busy ? ' disabled' : '') + '>Switch now</button>'
        + '<span class="dp-muted">Expires after 10 minutes.</span></div></div>';
    }
    var list = (r.info.conflicts || []).map(function(c) {
      return '<li>' + e(c.name) + (c.type === 'CNAME' ? ' points to ' + e(c.content) : ' has the address ' + e(c.content)) + '</li>';
    }).join('');
    var locked = (r.info.locked || []).length ? '<div class="dp-muted">' + e(plural(r.info.locked)) + ' attached to a Worker: we leave ' + (r.info.locked.length > 1 ? 'them' : 'it') + ' alone.</div>' : '';
    return '<div class="dp-box dp-warn"><div>Cloudflare already has records here:</div><ul>' + list + '</ul>'
      + '<div>' + (p.status && p.status.move
        ? 'Replace them once the padlock is ready (step 1 below): your site moves without downtime. Email is not affected.'
        : 'Replace them with your OpenPolsia website? The old website stops showing there. Email is not affected.') + '</div>' + locked
      + '<div class="dp-actions"><button type="button" class="dp-btn" data-dp="replace-yes"' + (p.busy ? ' disabled' : '') + '>Replace</button>'
      + '<button type="button" class="dp-btn dp-btn-ghost" data-dp="replace-no"' + (p.busy ? ' disabled' : '') + '>Keep them</button>'
      + '<span class="dp-muted">Expires after 10 minutes.</span></div></div>';
  }

  function renderEmpty(p) {
    var preview = p.env === 'preview', sug = previewSuggestion(p);
    if (preview && !p.formOpen) {
      if (sug) {
        return '<div class="dp-muted" style="margin-bottom:6px">Shows the latest preview.</div>'
          + '<button type="button" class="dp-btn dp-btn-ghost" data-dp="suggest"' + (p.busy ? ' disabled' : '') + '>' + (p.busy ? 'Connecting…' : 'Use ' + e(sug.hostname) + (sug.cloudflare ? ' (with Cloudflare)' : '')) + '</button> '
          + '<button type="button" class="dp-link" data-dp="open">Another address</button>' + msg(p);
      }
      return '<button type="button" class="dp-link" data-dp="open">Add a preview address</button>' + msg(p);
    }
    var ticks = !preview && p.ticks && p.ticks.length;
    return '<div class="dp-form"><input class="dp-input" data-dp-input type="text" inputmode="url" placeholder="' + (preview ? 'preview.mybusiness.com' : 'mybusiness.com') + '" maxlength="253" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="Your domain" value="' + e(p.typed || '') + '">'
      + '<button type="button" class="dp-btn" data-dp="' + (ticks ? 'setup' : 'connect') + '"' + (p.busy ? ' disabled' : '') + '>' + (p.busy ? 'Connecting…' : 'Connect') + '</button></div>'
      + (ticks ? ticksHTML(p) : '<div class="dp-muted" style="margin-top:4px">' + (preview
        ? 'It shows the latest preview.'
        : 'With and without www.')
      + (preview ? ' <button type="button" class="dp-link" data-dp="close">Cancel</button>' : '') + '</div>')
      + msg(p);
  }

  // --- Ticks for a new address ---
  var TICKS = ['bare', 'www', 'preview', 'email', 'wildcard'];
  var TICK_ON = { bare: 1, www: 1 };
  /** Second-level labels of two-label suffixes (co.uk, com.au): a guess for
   *  the labels only, the server decides */
  var SLD = { co: 1, com: 1, org: 1, net: 1, ac: 1, gov: 1, ne: 1, or: 1, ltd: 1, plc: 1, me: 1 };
  /** What was typed: the name, its domain (a guess), and whether it is a
   *  subdomain other than www (then that name itself is the address) */
  function typedName(v) {
    var host = String(v || '').trim().toLowerCase().replace(/^[a-z]+:\\/\\//, '').split(/[\\/?#]/)[0].replace(/\\.$/, '') || 'mybusiness.com';
    var l = host.split('.');
    var n = l.length >= 3 && SLD[l[l.length - 2]] && l[l.length - 1].length === 2 ? 3 : 2;
    var zone = l.slice(-n).join('.');
    var sub = host !== zone && host !== 'www.' + zone;
    return { host: host, zone: zone, sub: sub };
  }
  function tickLabel(k, t) {
    if (k === 'bare') return t.sub ? t.host : t.zone;
    if (k === 'www') return 'www.' + t.zone;
    if (k === 'preview') {
      if (!t.sub) return 'preview.' + t.zone;
      var head = t.host.slice(0, -(t.zone.length + 1)).split('.');
      head[0] = ('preview-' + head[0]).slice(0, 63);
      return head.join('.') + '.' + t.zone;
    }
    if (k === 'email') return 'hello@' + t.zone;
    return '*.' + t.zone + ' (any subdomain, for new apps)';
  }
  function ticksHTML(p) {
    if (!p.tick) { p.tick = {}; for (var k in TICK_ON) p.tick[k] = true; }
    var t = typedName(p.typed);
    return '<div class="dp-ticks">' + TICKS.filter(function(k) { return p.ticks.indexOf(k) >= 0; }).map(function(k) {
      return '<label data-dp-tickrow="' + k + '"' + (k === 'www' && t.sub ? ' style="display:none"' : '') + '><input type="checkbox" data-dp-tick="' + k + '"' + (p.tick[k] ? ' checked' : '') + '> <span data-dp-label="' + k + '">' + e(tickLabel(k, t)) + '</span></label>';
    }).join('') + '</div>';
  }
  /** Labels follow what is typed (no repaint: the input keeps its focus);
   *  a subdomain hides www (the name itself is the address) */
  function relabel(p) {
    var t = typedName(p.typed), els = p.el.querySelectorAll('[data-dp-label]');
    for (var i = 0; i < els.length; i++) els[i].textContent = tickLabel(els[i].getAttribute('data-dp-label'), t);
    var w = p.el.querySelector('[data-dp-tickrow="www"]');
    if (w) w.style.display = t.sub ? 'none' : '';
  }

  /** The other one of www and the bare domain: one line, never a step of its own */
  function bareLine(p, d, stepsShown) {
    var b = d.bare, a = d.guide && d.guide.apex;
    if (!b || !b.possible || !b.hostname) return '';
    var name = e(b.hostname) + (isWww(b.hostname) ? '' : ' (without www)');
    if (b.added) {
      var ac = d.diagnosis && d.diagnosis.apex;
      var state = b.live ? '<span class="dp-ok">sends visitors to ' + e(d.hostname) + ' ✓</span>'
        : ac && ac.check && ac.check.ok ? 'record found, securing the connection…' : 'waiting for its record';
      return '<div class="dp-line">' + name + ': ' + state + ' <button type="button" class="dp-link" data-dp="bare-remove">Stop using it</button></div>'
        + (!b.live && ac && ac.check && !ac.check.ok && ac.check.line ? '<div class="dp-problem">' + e(ac.check.line) + '</div>' : '');
    }
    if (b.note) return '<div class="dp-line dp-muted">' + e(b.note) + '</div>';
    if (a && a.records && a.records.length) {
      return '<div class="dp-line dp-muted">' + name + ' is not used. <button type="button" class="dp-link" data-dp="bare-add"' + (p.busy ? ' disabled' : '') + '>Use it too</button></div>';
    }
    // Forwarding, or nothing the provider can do: in the steps while they show, else one line
    return a && a.text && !stepsShown ? '<div class="dp-line dp-muted">' + e(a.text) + '</div>' : '';
  }

  /** The one render function: the panel's HTML from its state. */
  function renderDomainPanel(p) {
    p.copy = {}; p.seq = 0;
    var d = p.status, html = '';
    if (p.notice) html += noticeBox(p);
    if (p.replace) html += renderReplace(p);
    if (!d) return html + renderEmpty(p);

    var g = d.guide;
    html += '<div class="dp-head"><span class="dp-host">' + (d.live ? '<a href="https://' + e(d.hostname) + '" target="_blank" rel="noopener">' + e(d.hostname) + '</a>' : e(d.hostname)) + '</span>' + pill(d.badge || (d.live ? 'live' : 'action')) + '</div>';
    var stepsShown = false;
    if (!d.live) {
      html += '<div class="dp-line">' + e(d.stageLabel) + (d.checkedAt ? ' <span class="dp-muted">Checked at ' + e(when(d.checkedAt)) + '.</span>' : '') + '</div>';
      html += problems(d);
      if (d.releaseAt) html += '<div class="dp-problem">Not connected by ' + e(new Date(d.releaseAt).toLocaleDateString()) + '? Then we remove it (you can add it again).</div>';
      var cfHere = p.cf && d.provider && d.provider.key === 'cloudflare' && d.stage === 'record' && !d.inMain && !isHere(p, d.zone);
      if (cfHere) {
        var names = [d.hostname];
        if (d.bare && d.bare.added && d.bare.hostname) names.push(d.bare.hostname);
        if (d.extra && d.extra.preview) names.push(d.extra.preview);
        if (d.extra && d.extra.wildcard) names.push(d.extra.wildcard);
        if (d.extra && d.extra.email) names.push('the email records');
        html += '<div class="dp-box"><div class="dp-actions" style="margin-top:0"><a class="dp-btn dp-btn-cf" href="' + e(startUrl(p)) + '">Connect with Cloudflare</a>'
          + '<span class="dp-muted">' + (d.move ? 'We add the records, then switch once the padlock is ready.' : 'We add ' + (names.length > 1 ? 'the records for ' + e(joined(names)) + ' in one go' : 'the record for ' + e(d.hostname)) + '. If something is there already, we ask first.') + '</span></div>'
          + '<button type="button" class="dp-link" data-dp="manual">' + (p.manual ? 'Hide the steps' : 'Or add them by hand') + '</button></div>';
      }
      if (d.move && (!cfHere || p.manual)) {
        stepsShown = true;
        html += moveHTML(p, d);
      } else if (d.move) {
        // Connect with Cloudflare does both steps
      } else if (d.inMain && d.stage === 'record') html += '<div class="dp-line dp-muted">Its record is in the table above.</div>';
      else if (d.stage === 'record' && (!cfHere || p.manual)) {
        stepsShown = true;
        html += stepsHTML(p, g);
      }
    }
    html += bareLine(p, d, stepsShown);

    // DNS in our account (bought or moved here): the records are ours to add, no one to send steps to
    var dnsHere = isHere(p, d.zone);
    if (!d.live && p.share && !dnsHere) {
      p.copy['share-url'] = p.share.url; p.copy['share-text'] = p.share.text;
      html += '<div class="dp-box"><div>For whoever manages your domain: only the steps for ' + e(d.hostname) + '.</div>'
        + '<div class="dp-line"><code style="word-break:break-all">' + e(p.share.url) + '</code></div>'
        + '<div class="dp-actions"><button type="button" class="dp-copy" data-dp-copy="share-url">Copy link</button>'
        + '<button type="button" class="dp-copy" data-dp-copy="share-text">Copy the steps as text</button></div></div>';
    }
    html += '<div class="dp-foot">';
    if (!d.live) {
      html += '<button type="button" class="dp-b" data-dp="check"' + (p.busy ? ' disabled' : '') + '>' + (p.busy ? 'Checking…' : 'Check now') + '</button>';
      if (!p.share && !dnsHere) html += '<button type="button" class="dp-b" data-dp="share">Send the steps to someone</button>';
    }
    html += '<button type="button" class="dp-b" data-dp="remove">Remove</button></div>';
    return html + msg(p);
  }

  function isWww(h) { return String(h || '').indexOf('www.') === 0; }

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
    if (typeof data.cloudflare === 'boolean') p.cf = data.cloudflare;
    if ('domain' in data) p.status = data.domain || null;
    schedule(p);
    // The preview panel suggests preview.<this domain>: repaint it
    if (p.env === 'production') {
      var pv = PANELS[key(p.company, p.app, 'preview')];
      if (pv && !pv.status) paint(pv);
      // "*" points to this table (or not anymore)
      for (var i = 0; i < WILDS.length; i++) if (!WILDS[i].busy) paintWildcard(WILDS[i]);
    }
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
    var m = p.status && p.status.move;
    // A move: the switch is seen within seconds (step 2), the records sooner
    var early = Date.now() - p.pollStart < 10 * 60000;
    var wait = m && early ? (m.step === 'switch' ? 4000 : 15000) : early ? 30000 : 60000;
    p.timer = setTimeout(function() {
      if (!document.body.contains(p.el)) return;
      if (document.hidden) { schedule(p); return; }
      refresh(p, false);
    }, wait);
  }

  /** The waiting question (replace) or what Cloudflare said (retry), by state */
  function loadPending(p, state) {
    req('GET', '/api/domains/cloudflare/pending?state=' + encodeURIComponent(state)).then(function(data) {
      if (data.error || !data.purpose) { p.replace = null; p.notice = { code: 'expired' }; }
      else if (data.purpose === 'replace') p.replace = { state: state, info: data };
      else p.notice = { code: data.result, state: state, error: data.error, locked: data.locked };
      paint(p);
    }, function() { p.replace = null; p.notice = { code: 'failed' }; paint(p); });
  }

  /** The answer of /replace or /retry: {result, state?, error?, locked?} */
  function takeOutcome(p, data) {
    p.replace = null;
    if ((data.result === 'replace' || data.result === 'cert_wait') && data.state) {
      // cert_wait: a move whose padlock isn't ready: the same question again
      p.notice = data.result === 'cert_wait' ? { code: 'cert_wait' } : null; p.replace = { state: data.state, info: null };
      loadPending(p, data.state);
    } else {
      p.notice = { code: data.result, state: data.state || null, error: data.error || null, locked: data.locked || null };
    }
    refresh(p, false);
  }

  function act(p, what) {
    if (what === 'open') { p.formOpen = true; p.msg = ''; p.focus = true; return paint(p); }
    if (what === 'close') { p.formOpen = false; p.msg = ''; return paint(p); }
    if (what === 'dismiss') { p.notice = null; return paint(p); }
    if (what === 'manual') { p.manual = !p.manual; return paint(p); }
    if (what === 'check') return refresh(p, true);
    var run = function(method, url, body, after) {
      p.busy = true; p.msg = ''; paint(p);
      req(method, url, body).then(function(data) {
        p.busy = false;
        if (data.error) p.msg = data.error; else after(data);
        paint(p);
      }, function() { p.busy = false; p.msg = 'Something went wrong. Please try again.'; paint(p); });
    };
    if (what === 'cf-again') {
      // One Try again at a time: the state is single use
      if (p.busy) return;
      var w = p.notice ? cfWords(p, p.notice) : null;
      // The token still waits on the server: no new sign-in. Else a new one.
      if (w && w.again === 'retry' && p.notice.state) {
        return run('POST', '/api/domains/cloudflare/retry', { state: p.notice.state }, function(data) {
          if (data.result === 'expired') { location.href = startUrl(p); return; }
          takeOutcome(p, data);
        });
      }
      location.href = startUrl(p);
      return;
    }
    if (what === 'setup') {
      var inp = p.el.querySelector('[data-dp-input]');
      var dom = inp ? inp.value.trim() : '';
      if (!dom) { p.msg = 'Type your domain, for example mybusiness.com.'; return paint(p); }
      var body = { domain: dom };
      for (var t in p.tick) body[t] = !!p.tick[t];
      // A subdomain: its own name is the address (www is hidden)
      if (typedName(dom).sub) body.www = false;
      return run('POST', '/api/company/' + encodeURIComponent(p.company) + '/domains/' + encodeURIComponent(p.app) + '/setup', body, function(data) {
        // Everything ticked is on the page now (and what couldn't be done, once)
        if (data.errors && data.errors.length) { try { alert(data.errors.join('\\n')); } catch (x) {} }
        location.reload();
      });
    }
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
      if (!p.status || !confirm('Remove ' + p.status.hostname + '? ' + (p.env === 'preview' ? 'The preview keeps working on its openpolsia.app address.' : 'Your website stays on its openpolsia.app address.') + ' Also delete its DNS record at your provider, so nobody else can use it.')) return;
      return run('DELETE', api(p), null, function(data) { p.share = null; p.notice = null; setStatus(p, data); });
    }
    if (what === 'bare-add') return run('POST', api(p) + '/bare', null, function(data) { setStatus(p, data); });
    if (what === 'bare-remove') {
      var other = p.status && p.status.bare.hostname;
      if (!confirm('Stop using ' + other + '? Visitors who type it with' + (isWww(other) ? '' : 'out') + ' www won\\'t arrive anymore.')) return;
      return run('DELETE', api(p) + '/bare', null, function(data) { setStatus(p, data); });
    }
    if (what === 'share') return run('POST', api(p) + '/share', null, function(data) { p.share = { url: data.url, text: data.text }; });
    if (what === 'replace-yes' || what === 'replace-no') {
      var state = p.replace && p.replace.state;
      return run('POST', '/api/domains/cloudflare/replace', { state: state, replace: what === 'replace-yes' }, function(data) { takeOutcome(p, data); });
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
    if (first) p.cf = el.getAttribute('data-cf') === '1';
    p.here = (el.getAttribute('data-here') || '').split(',').filter(Boolean);
    p.ticks = (el.getAttribute('data-ticks') || '').split(',').filter(Boolean);
    el.setAttribute('data-dp-bound', '1');
    if (!el.getAttribute('data-dp-listen')) {
      el.setAttribute('data-dp-listen', '1');
      el.addEventListener('click', function(ev) {
        var t = ev.target.closest ? ev.target.closest('[data-dp],[data-dp-copy]') : null;
        if (!t || !el.contains(t)) return;
        var c = t.getAttribute('data-dp-copy');
        if (c) return copyText(p.copy[c] || '', t);
        act(p, t.getAttribute('data-dp'));
      });
      el.addEventListener('input', function(ev) { if (ev.target.hasAttribute && ev.target.hasAttribute('data-dp-input')) { p.typed = ev.target.value; relabel(p); } });
      el.addEventListener('change', function(ev) {
        var k = ev.target.getAttribute && ev.target.getAttribute('data-dp-tick');
        if (k) { p.tick = p.tick || {}; p.tick[k] = !!ev.target.checked; }
      });
      el.addEventListener('keydown', function(ev) { if (ev.key === 'Enter' && ev.target.hasAttribute && ev.target.hasAttribute('data-dp-input')) act(p, p.env === 'production' && p.ticks && p.ticks.length ? 'setup' : 'connect'); });
    }
    paint(p);
    if (first) {
      takeCfResult(p);
      refresh(p, false);
    } else schedule(p);
  }

  // Back from "Connect with Cloudflare": ?app=<app>&env=<env>&domain_cf=<code>[&state=]
  function takeCfResult(p) {
    var q = new URLSearchParams(location.search);
    var code = q.get('domain_cf');
    if (!code || (q.get('app') || 'site') !== p.app || (q.get('env') || 'production') !== p.env) return;
    var state = q.get('state');
    if (state && /^[A-Za-z0-9_-]{43}$/.test(state)) {
      if (code === 'replace') p.replace = { state: state, info: null };
      else p.notice = { code: code, state: state };
      loadPending(p, state);
    } else if (code !== 'replace') {
      p.notice = { code: code };
    }
    q.delete('domain_cf'); q.delete('state'); q.delete('env');
    var rest = q.toString();
    try { history.replaceState(null, '', location.pathname + (rest ? '?' + rest : '') + location.hash); } catch (x) {}
  }

  function scan(root) {
    var els = (root || document).querySelectorAll ? (root || document).querySelectorAll('.domain-panel:not([data-dp-bound])') : [];
    for (var i = 0; i < els.length; i++) bind(els[i]);
    var ws = (root || document).querySelectorAll ? (root || document).querySelectorAll('.wildcard-panel:not([data-wc-bound])') : [];
    for (var j = 0; j < ws.length; j++) if ((' ' + (ws[j].className || '') + ' ').indexOf(' wildcard-panel ') >= 0) bindWildcard(ws[j]);
  }

  // --- "*": any subdomain of a domain, for new apps ---
  var WPILLS = { live: 'Live', action: 'Needs action' };
  /** The "*" panels (repainted when the address panel's table changes) */
  var WILDS = [];
  function wcApi(w, zone) { return '/api/company/' + encodeURIComponent(w.company) + '/wildcard/' + encodeURIComponent(zone); }
  /** The production panel of this app shows "*" of this zone in its table */
  function wcInMain(w, s) {
    var prod = PANELS[key(w.company, w.app, 'production')];
    var d = prod && prod.status;
    return !!(d && !d.live && d.extra && d.extra.wildcard === s.name);
  }
  function renderWildcardPanel(w) {
    w.copy = {}; w.seq = 0; w.id = w.id || 'wc';
    var html = (w.status || []).map(function(s) {
      var out = '<div class="wc-one"><div class="dp-head"><span class="dp-host">' + e(s.name) + '</span>'
        + '<span class="dp-pill dp-pill-' + (s.live ? 'live' : 'action') + '">' + WPILLS[s.live ? 'live' : 'action'] + '</span></div>';
      if (s.live) out += '<div class="dp-muted">The AI can put an app on any subdomain of ' + e(s.zone) + ', for example shop.' + e(s.zone) + '.</div>';
      else if (wcInMain(w, s)) out += '<div class="dp-muted">Its record is in the table above.</div>';
      else {
        if (w.cf && s.provider && s.provider.key === 'cloudflare' && !isHere(w, s.zone)) {
          out += '<div class="dp-actions" style="margin-top:4px"><a class="dp-btn dp-btn-cf" href="' + e('/api/domains/cloudflare/start?company=' + encodeURIComponent(w.company) + '&app=' + encodeURIComponent(w.app) + '&env=production&zone=' + encodeURIComponent(s.zone)) + '">Connect with Cloudflare</a></div>';
        }
        out += recordTable(w, { table: s.records, labels: s.labels, proxy: s.proxy });
      }
      return out + '<div class="dp-foot">' + (!s.live && !wcInMain(w, s) ? '<button type="button" class="dp-b" data-wc="check" data-zone="' + e(s.zone) + '"' + (w.busy ? ' disabled' : '') + '>' + (w.busy ? 'Checking…' : 'Check now') + '</button>' : '')
        + '<button type="button" class="dp-b" data-wc="remove" data-zone="' + e(s.zone) + '">Remove</button></div></div>';
    }).join('');
    html += (w.offer || []).filter(function(z) { return !(w.status || []).some(function(s) { return s.zone === z; }); }).map(function(z) {
      return '<div class="dp-ticks"><label><input type="checkbox" data-wc="add" data-zone="' + e(z) + '"' + (w.busy ? ' disabled' : '') + '> <span>*.' + e(z) + ' (any subdomain, for new apps)</span></label></div>';
    }).join('');
    return html + (w.msg ? '<div class="dp-err">' + e(w.msg) + '</div>' : '');
  }
  function paintWildcard(w) {
    if (!w.el || !document.body.contains(w.el)) return;
    w.el.innerHTML = renderWildcardPanel(w);
    clearTimeout(w.timer);
    if ((w.status || []).some(function(s) { return !s.live; })) w.timer = setTimeout(function() { if (!document.hidden) refreshWildcards(w, false); else paintWildcard(w); }, 30000);
  }
  function refreshWildcards(w, force, only) {
    var list = (w.status || []).filter(function(s) { return !s.live && (!only || s.zone === only); });
    if (!list.length) return paintWildcard(w);
    if (force) { w.busy = true; paintWildcard(w); }
    Promise.all(list.map(function(s) {
      return req('GET', wcApi(w, s.zone) + (force ? '?force=1' : '')).then(function(data) {
        if (data && data.wildcard) w.status = w.status.map(function(x) { return x.zone === s.zone ? data.wildcard : x; });
      }, function() {});
    })).then(function() { w.busy = false; paintWildcard(w); });
  }
  function bindWildcard(el) {
    var w = { el: el, company: el.getAttribute('data-company') || '', app: el.getAttribute('data-app') || 'site', cf: el.getAttribute('data-cf') === '1', here: (el.getAttribute('data-here') || '').split(',').filter(Boolean), status: [], offer: [] };
    try { w.status = JSON.parse(el.getAttribute('data-status') || '[]') || []; } catch (x) {}
    try { w.offer = JSON.parse(el.getAttribute('data-offer') || '[]') || []; } catch (x) {}
    el.setAttribute('data-wc-bound', '1');
    WILDS.push(w);
    el.addEventListener('click', function(ev) {
      var t = ev.target.closest ? ev.target.closest('[data-wc],[data-dp-copy]') : null;
      if (!t || !el.contains(t)) return;
      var c = t.getAttribute('data-dp-copy');
      if (c) return copyText(w.copy[c] || '', t);
      var what = t.getAttribute('data-wc'), zone = t.getAttribute('data-zone') || '';
      if (what === 'check') return refreshWildcards(w, true, zone);
      if (what === 'remove') {
        if (!confirm('Stop using *.' + zone + '? Apps already on a subdomain keep working; the AI can\\'t add new ones. Also delete the * record at your provider, so nobody else can use it.')) return;
        req('DELETE', wcApi(w, zone)).then(function() { w.status = w.status.filter(function(s) { return s.zone !== zone; }); if (w.offer.indexOf(zone) < 0) w.offer.push(zone); paintWildcard(w); });
        return;
      }
      if (what === 'add') {
        w.busy = true; w.msg = ''; paintWildcard(w);
        req('POST', '/api/company/' + encodeURIComponent(w.company) + '/domains/' + encodeURIComponent(w.app) + '/setup', { domain: zone, wildcard: true }).then(function(data) {
          w.busy = false;
          if (data.error || (data.errors && data.errors.length)) { w.msg = data.error || data.errors.join(' '); return paintWildcard(w); }
          location.reload();
        }, function() { w.busy = false; w.msg = 'Something went wrong. Please try again.'; paintWildcard(w); });
      }
    });
    paintWildcard(w);
    refreshWildcards(w, false);
  }

  // --- The catch-all: every subdomain of a domain bought here to one app ---
  function bindCatchall(el) {
    el.setAttribute('data-ca-bound', '1');
    el.addEventListener('click', function(ev) {
      var t = ev.target.closest ? ev.target.closest('[data-ca]') : null;
      if (!t || !el.contains(t) || t.disabled) return;
      var what = t.getAttribute('data-ca'), zone = t.getAttribute('data-zone') || '';
      var url = '/api/company/' + encodeURIComponent(el.getAttribute('data-company') || '') + '/catchall/' + encodeURIComponent(zone);
      if (what === 'remove' && !confirm('Stop sending every subdomain of ' + zone + ' here? Addresses given to an app keep working.')) return;
      t.disabled = true;
      var msg = el.querySelector('.ca-msg');
      req(what === 'remove' ? 'DELETE' : 'POST', url, what === 'remove' ? null : { app: el.getAttribute('data-app') || 'site' }).then(function(data) {
        if (data && data.error) { t.disabled = false; if (msg) msg.textContent = data.error; return; }
        location.reload();
      }, function() { t.disabled = false; if (msg) msg.textContent = 'Something went wrong. Please try again.'; });
    });
  }
  var cas = document.querySelectorAll ? document.querySelectorAll('.catchall-panel:not([data-ca-bound])') : [];
  for (var ci = 0; ci < cas.length; ci++) bindCatchall(cas[ci]);

  window.renderDomainPanel = renderDomainPanel;
  window.renderWildcardPanel = renderWildcardPanel;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function() { scan(); });
  else scan();
})();
`;
