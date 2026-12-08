// The read-only share page /domain-steps/<token>: the steps to connect one
// domain, for whoever manages it (no login). It shows only the domain, the
// steps for its DNS provider and what DNS shows now; nothing about the
// company. Everything is escaped; DNS answers are untrusted.

import { escapeHtml } from "../../../platform/types";
import { DEFAULT_BRAND, type Brand } from "../../../platform/brand";
import type { ShareView } from "../domain-setup";
import { TABLE_STEP } from "../domain-guide";

function page(title: string, body: string, nonce: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>${escapeHtml(title)}</title>
<style nonce="${nonce}">
  :root { --bg: #fff; --fg: #111; --muted: #666; --line: #ddd; --soft: #f5f5f5; --warn: #fff6e0; --warn-line: #f0c36d; --ok: #1e8449; }
  @media (prefers-color-scheme: dark) { :root { --bg: #121212; --fg: #e6e6e6; --muted: #999; --line: #333; --soft: #1c1c1c; --warn: #2a2414; --warn-line: #8a6d2b; --ok: #58d68d; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.55 -apple-system, "Segoe UI", Helvetica, Arial, sans-serif; }
  main { max-width: 640px; margin: 0 auto; padding: 24px 16px 48px; }
  h1 { font-size: 22px; margin: 0 0 4px; word-break: break-all; }
  .muted { color: var(--muted); font-size: 14px; }
  .rec { border: 1px solid var(--line); border-radius: 8px; margin: 10px 0; overflow-x: auto; }
  table { border-collapse: collapse; width: 100%; font-size: 14px; }
  th { text-align: left; font-weight: 600; color: var(--muted); font-size: 13px; padding: 6px 10px; border-bottom: 1px solid var(--line); white-space: nowrap; }
  td { padding: 6px 10px; border-top: 1px solid var(--line); vertical-align: top; }
  tbody tr:first-child td { border-top: 0; }
  code { font-family: ui-monospace, Menlo, monospace; font-size: 13.5px; word-break: break-all; }
  tr.note td { color: var(--muted); font-size: 13px; border-top: 0; padding-top: 0; }
  button { font: inherit; font-size: 13px; padding: 5px 10px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: inherit; cursor: pointer; }
  td button { font-size: 11px; padding: 1px 6px; }
  .box { border: 1px solid var(--warn-line); background: var(--warn); border-radius: 8px; padding: 10px 12px; margin: 10px 0; font-size: 15px; }
  .ok { color: var(--ok); }
  ol { padding-left: 20px; } li { margin: 8px 0; }
  a { color: inherit; }
</style></head><body><main>${body}</main></body></html>`;
}

function records(v: ShareView, copy: string[], list = v.guide.table): string {
  const g = v.guide;
  const l = g.labels;
  const cols = g.proxy ? 4 : 3;
  const cell = (val: string) => {
    copy.push(val);
    return `<td><code>${escapeHtml(val)}</code> <button type="button" data-copy="${copy.length - 1}">Copy</button></td>`;
  };
  const rows = list
    .map(
      (r) =>
        `<tr><td>${escapeHtml(r.type)}</td>${cell(r.name)}${cell(r.value)}${g.proxy ? "<td>DNS only</td>" : ""}</tr>` +
        (r.note ? `<tr class="note"><td colspan="${cols}">${escapeHtml(r.note)}</td></tr>` : "")
    )
    .join("");
  return `<div class="rec"><table><thead><tr><th>${escapeHtml(l.type)}</th><th>${escapeHtml(l.name)}</th><th>${escapeHtml(l.value)}</th>${g.proxy ? "<th>Proxy</th>" : ""}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

function checksHTML(v: ShareView): string {
  const lines = [...v.checks.filter((c) => !c.ok), ...(v.bare && !v.bare.ok ? [v.bare.check] : [])].map((c) => c.line).filter(Boolean) as string[];
  const status = v.live
    ? `<p class="ok"><strong>Done: ${escapeHtml(v.hostname)} works.</strong></p>`
    : v.stage === "ssl"
      ? `<p class="ok"><strong>The record is right.</strong> The secure connection (padlock) is being set up; this takes a few minutes.</p>`
      : "";
  return status + lines.map((x) => `<div class="box">${escapeHtml(x)}</div>`).join("");
}

/** Move without downtime (domain-move.ts): records first, then the switch. */
function moveSteps(v: ShareView, copy: string[]): string {
  const m = v.move!;
  const ready = `Padlock: ${m.certReady ? "ready" : "being made"}.${m.cloudflareDns ? "" : ` Address: ${m.hostReady ? "ready" : "waiting for the TXT record"}.`}`;
  return (
    `<li>Add ${m.records.length > 1 ? "these records" : "this record"}. The site stays up.${m.records.length ? records(v, copy, m.records) : `<p class="muted">Cloudflare is preparing them: check again in a minute.</p>`}<span class="muted">${escapeHtml(ready)}</span></li>` +
    `<li>${m.step === "switch" ? "Now" : "Then"} change ${m.changes.length > 1 ? "these records" : "the record"}: live ${m.cloudflareDns ? "within seconds" : "at once"}.${records(v, copy, m.changes)}</li>`
  );
}

export function domainStepsPage(v: ShareView, nonce: string, brand: Brand = DEFAULT_BRAND): string {
  const g = v.guide;
  const copy: string[] = [];
  const steps = v.move && !v.live ? moveSteps(v, copy) : g.steps
    .map((s, i) => {
      let li = escapeHtml(s);
      if (i === 0 && g.provider.helpUrl) li += ` <a href="${escapeHtml(g.provider.helpUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(g.provider.name)} help</a>`;
      if (i === TABLE_STEP) li += records(v, copy);
      return `<li>${li}</li>`;
    })
    .join("");
  let body = `<h1>Connect ${escapeHtml(v.hostname)}</h1>
<p class="muted">Someone asked you to point this domain to their website on ${escapeHtml(brand.name)}. It takes a few minutes.</p>
<div id="checks">${checksHTML(v)}</div>
<ol>${steps}</ol>${g.bareNote ? `<p class="muted">${escapeHtml(g.bareNote)}</p>` : ""}`;
  copy.push(v.text);
  body += `<p><button type="button" id="check">Check now</button> <button type="button" data-copy="${copy.length - 1}">Copy all steps as text</button></p>
<p class="muted">We check the domain automatically. When it works, the owner gets an email.</p>
<script nonce="${nonce}">
(function() {
  var COPY = ${JSON.stringify(copy).replace(/</g, "\\u003c")};
  function e(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  document.addEventListener('click', function(ev) {
    var b = ev.target.closest && ev.target.closest('[data-copy]');
    if (!b) return;
    var t = COPY[+b.getAttribute('data-copy')] || '';
    var done = function() { var o = b.textContent; b.textContent = 'Copied'; setTimeout(function() { b.textContent = o; }, 1500); };
    if (navigator.clipboard) navigator.clipboard.writeText(t).then(done);
  });
  var btn = document.getElementById('check');
  btn.addEventListener('click', function() {
    btn.disabled = true; btn.textContent = 'Checking…';
    fetch(location.pathname.replace(/\\/$/, '') + '/check').then(function(r) { return r.json(); }).then(function(v) {
      btn.disabled = false; btn.textContent = 'Check now';
      if (v.error) { document.getElementById('checks').innerHTML = '<div class="box">' + e(v.error) + '</div>'; return; }
      var html = v.live ? '<p class="ok"><strong>Done: ' + e(v.hostname) + ' works.</strong></p>'
        : v.stage === 'ssl' ? '<p class="ok"><strong>The record is right.</strong> The secure connection (padlock) is being set up; this takes a few minutes.</p>' : '';
      (v.checks || []).filter(function(c) { return !c.ok && c.line; }).forEach(function(c) { html += '<div class="box">' + e(c.line) + '</div>'; });
      if (!html) html = '<p class="muted">Nothing found yet. Changes can take a few minutes to show.</p>';
      document.getElementById('checks').innerHTML = html;
    }, function() { btn.disabled = false; btn.textContent = 'Check now'; });
  });
})();
</script>`;
  return page(`Connect ${v.hostname}`, body, nonce);
}

export function domainStepsNotFound(nonce: string): string {
  return page("Link not found", `<h1>This link doesn't work anymore</h1><p class="muted">The domain was removed, or the link is wrong. Ask the person who sent it for a new one.</p>`, nonce);
}
