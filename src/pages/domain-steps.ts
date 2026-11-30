// The read-only share page /domain-steps/<token>: the steps to connect one
// domain, for whoever manages it (no login). It shows only the domain, the
// steps for its DNS provider and what DNS shows now; nothing about the
// company. Everything is escaped; DNS answers are untrusted.

import { escapeHtml } from "../types";
import type { ShareView } from "../domain-setup";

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
  .rec { border: 1px solid var(--line); border-radius: 8px; margin: 10px 0; overflow: hidden; }
  .row { display: flex; gap: 8px; align-items: center; padding: 8px 10px; border-top: 1px solid var(--line); flex-wrap: wrap; }
  .row:first-child { border-top: 0; }
  .label { width: 140px; flex: none; color: var(--muted); font-size: 14px; }
  .val { flex: 1; min-width: 0; font-family: ui-monospace, Menlo, monospace; font-size: 14px; word-break: break-all; }
  .note { padding: 8px 10px; font-size: 14px; color: var(--muted); border-top: 1px solid var(--line); background: var(--soft); }
  button { font: inherit; font-size: 13px; padding: 5px 10px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: inherit; cursor: pointer; }
  .box { border: 1px solid var(--warn-line); background: var(--warn); border-radius: 8px; padding: 10px 12px; margin: 10px 0; font-size: 15px; }
  .ok { color: var(--ok); }
  ol { padding-left: 20px; } li { margin: 8px 0; }
  a { color: inherit; }
  @media (max-width: 480px) { .label { width: 100%; } }
</style></head><body><main>${body}</main></body></html>`;
}

function records(v: ShareView, rows: ShareView["guide"]["records"], copy: string[]): string {
  const l = v.guide.labels;
  return rows
    .map((r) => {
      const field = (label: string, val: string) => {
        copy.push(val);
        return `<div class="row"><span class="label">${escapeHtml(label)}</span><span class="val">${escapeHtml(val)}</span><button type="button" data-copy="${copy.length - 1}">Copy</button></div>`;
      };
      return `<div class="rec">${field(l.type, r.type)}${field(l.name, r.name)}${field(l.value, r.value)}${r.note ? `<div class="note">${escapeHtml(r.note)}</div>` : ""}</div>`;
    })
    .join("");
}

function checksHTML(v: ShareView): string {
  const bad = v.checks.filter((c) => !c.ok);
  const status = v.live
    ? `<p class="ok"><strong>Done: ${escapeHtml(v.hostname)} works.</strong></p>`
    : v.stage === "ssl"
      ? `<p class="ok"><strong>The record is right.</strong> The secure connection (padlock) is being set up; this takes a few minutes.</p>`
      : "";
  return (
    status +
    bad
      .map(
        (c) =>
          `<div class="box">${c.weSee ? `<div><strong>We see:</strong> ${escapeHtml(c.weSee)}</div>` : ""}${c.weNeed ? `<div><strong>We need:</strong> ${escapeHtml(c.weNeed)}</div>` : ""}${c.fix ? `<div><strong>What to do:</strong> ${escapeHtml(c.fix)}</div>` : ""}</div>`
      )
      .join("")
  );
}

export function domainStepsPage(v: ShareView, nonce: string): string {
  const g = v.guide;
  const copy: string[] = [];
  const provider = g.provider.key === "other" ? `the company where ${g.zone} is registered` : g.provider.name;
  let body = `<h1>Connect ${escapeHtml(v.hostname)}</h1>
<p class="muted">Someone asked you to point this domain to their website on OpenPolsia. It takes a few minutes.</p>
<div id="checks">${checksHTML(v)}</div>
<ol>
<li>Sign in at ${escapeHtml(provider)} and open the DNS settings (DNS records) of ${escapeHtml(g.zone)}.${
    g.provider.helpUrl ? ` <a href="${escapeHtml(g.provider.helpUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(g.provider.name)} help</a>` : ""
  }</li>
<li>Add ${g.records.length > 1 ? "these records" : "this record"}:${records(v, g.records, copy)}</li>
</ol>
<p><strong>Good to know</strong></p><ul>${g.tips.map((t) => `<li>${escapeHtml(t)}</li>`).join("")}</ul>`;
  if (g.apex) {
    body += `<p><strong>Without www (${escapeHtml(g.apex.hostname)})</strong></p><p>${escapeHtml(g.apex.text)}</p>${records(v, g.apex.records, copy)}`;
  }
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
      (v.checks || []).filter(function(c) { return !c.ok; }).forEach(function(c) {
        html += '<div class="box">' + (c.weSee ? '<div><strong>We see:</strong> ' + e(c.weSee) + '</div>' : '') + (c.weNeed ? '<div><strong>We need:</strong> ' + e(c.weNeed) + '</div>' : '') + (c.fix ? '<div><strong>What to do:</strong> ' + e(c.fix) + '</div>' : '') + '</div>';
      });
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
