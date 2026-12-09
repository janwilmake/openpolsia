// "Email from hello@yourdomain" on the website's domain page
// (/dashboard/:id/domain?app=site, see domain-page.ts and mail-domain.ts).
// Rendered on the server from the stored state; every button posts to
// /api/company/:id/mail-domain[...] (mail-domain-routes.ts) and reloads the
// page. Uses the domain panel's styles (dp-*, MAIL_PANEL_CSS). Everything from DNS, Resend or
// the founder is escaped.

import { escapeHtml } from "../../../platform/types";
import type { MailDomainView } from "../mail-domain";
import { DOMAIN_PANEL_CSS } from "../../domains/pages/domain-panel";

export interface MailPanelInput {
  companyId: string;
  slug: string;
  /** The company's address on its brand's mail domain (<slug>@openpolsia.app,
   *  <slug>@firmkit.cloud); <slug>@openpolsia.app when not given */
  address?: string;
  /** The owner passes the gate (pricing.ts: a card with auto-recharge) */
  eligible: boolean;
  /** Connect with Cloudflare may be shown (cloudflareConnectAvailable) */
  cloudflare: boolean;
  /** Prefilled domain: the one of the website's own address */
  suggest: string | null;
  view: MailDomainView | null;
  /** ?mail_cf= after Connect with Cloudflare */
  result: string | null;
}

const e = (v: unknown) => escapeHtml(String(v == null ? "" : v));

const CF_WORDS: Record<string, { text: string; bad: boolean }> = {
  done: { text: "Done: the records are in Cloudflare. Resend checks them now, usually within minutes.", bad: false },
  partial: { text: "We added what we could. Some names already had other records, so we left them: add the rest by hand (below).", bad: true },
  denied: { text: "Nothing was changed in Cloudflare.", bad: false },
  expired: { text: "That took too long or the link was already used. Please try again.", bad: true },
  not_cloudflare: { text: "Your domain doesn't use Cloudflare's nameservers. Add the records by hand (below).", bad: true },
  zone_not_found: { text: "This domain is not in the Cloudflare account you picked. Try again with the account that has it, or add the records by hand.", bad: true },
  zone_not_active: { text: "This domain is in your Cloudflare account but not active yet. Nothing was changed.", bad: true },
  token_failed: { text: "Cloudflare did not let us in.", bad: true },
  records_failed: { text: "Cloudflare refused a record. Try again, or add the rest by hand.", bad: true },
  claim_failed: { text: "We couldn't set up email on that domain. Please try again.", bad: true },
  failed: { text: "Something went wrong with Cloudflare.", bad: true },
};

function when(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  return isNaN(d.getTime()) ? "" : d.toUTCString().slice(5, 22) + " UTC";
}

function recordTable(v: MailDomainView): string {
  const rows = v.records.filter((r) => !r.ok);
  if (!rows.length) return "";
  const prio = rows.some((r) => typeof r.priority === "number");
  const cols = prio ? 4 : 3;
  const copy = (val: string) => `<button type="button" class="dp-copy" data-mp-copy="${e(val)}">Copy</button>`;
  const head = `<tr><th>${e(v.labels.type)}</th><th>${e(v.labels.name)}</th><th>${e(v.labels.value)}</th>${prio ? "<th>Priority</th>" : ""}</tr>`;
  const body = rows
    .map(
      (r) =>
        `<tr><td>${e(r.type)}</td><td><code>${e(r.name)}</code>${copy(r.name)}</td><td><code>${e(r.value)}</code>${copy(r.value)}</td>${prio ? `<td>${typeof r.priority === "number" ? r.priority : ""}</td>` : ""}</tr>` +
        (r.note ? `<tr class="dp-note-row"><td colspan="${cols}">${e(r.note)}</td></tr>` : "")
    )
    .join("");
  return `<div class="dp-table-wrap"><table class="dp-table"><thead>${head}</thead><tbody>${body}</tbody></table></div>`;
}

function steps(v: MailDomainView): string {
  const table = recordTable(v);
  if (!table) return "";
  const p = v.provider;
  const where = p.key === "other" ? `the company where you bought ${v.domain}` : p.name;
  const help = p.helpUrl ? ` <a href="${e(p.helpUrl)}" target="_blank" rel="noopener" style="color:inherit">${e(p.key === "other" ? "Help" : p.name + " help")}</a>` : "";
  return `<ol><li>Sign in at ${e(where)} and open the DNS records of ${e(v.domain)}${p.open ? ` (${e(p.open)})` : ""}.${help}</li>`
    + `<li>Add ${v.records.filter((r) => !r.ok).length > 1 ? "these records" : "this record"}. Type the ${e(v.labels.name)} exactly as shown, not the full domain. Keep the records you have.${table}</li></ol>`;
}

function receivingLine(v: MailDomainView, address: string): string {
  if (!v.receivingPlanned) {
    return `<div class="dp-line dp-muted">${e(v.domain)} already has email, so your inbox stays as it is. Replies to the AI still reach it (through ${e(address)}).</div>`;
  }
  if (v.receiving) return `<div class="dp-line"><span class="dp-ok">Replies come straight to the AI ✓</span></div>`;
  return v.status === "verified"
    ? `<div class="dp-line dp-muted">Receiving is still being checked. Until then, replies reach the AI through ${e(address)}.</div>`
    : "";
}

/** The section's content, in its container (the script finds it there). */
const brandAddress = (i: MailPanelInput) => i.address || `${i.slug}@openpolsia.app`;

export function mailPanelHTML(i: MailPanelInput): string {
  return `<div class="mail-panel" data-company="${e(i.companyId)}" data-slug="${e(i.slug)}"${i.view ? ` data-domain="${e(i.view.domain)}"` : ""}>${panelBody(i)}</div>`;
}

/** The domain panel's styles (domain-panel.ts), for the mail panel. */
export const MAIL_PANEL_CSS = DOMAIN_PANEL_CSS.replace(/\.domain-panel/g, ".mail-panel");

function panelBody(i: MailPanelInput): string {
  const v = i.view;
  const notice = i.result && CF_WORDS[i.result] ? CF_WORDS[i.result] : null;
  let html = notice ? `<div class="dp-box${notice.bad ? " dp-warn" : ""}">${e(notice.text)}</div>` : "";
  const err = `<div class="dp-err" data-mp-err></div>`;
  const remove = `<button type="button" class="dp-link" data-mp="remove">Remove</button>`;

  if (!v) {
    if (!i.eligible) {
      return html + '<div class="dp-muted">Email on your own domain needs a card with auto-recharge. <a href="/billing" style="color:inherit">Billing</a></div>';
    }
    return html
      + `<div class="dp-form"><input class="dp-input" data-mp-local type="text" value="hello" maxlength="32" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="The part before the @" style="flex:0 1 120px">`
      + `<span style="align-self:center">@</span>`
      + `<input class="dp-input" data-mp-domain type="text" inputmode="url" placeholder="mybusiness.com" value="${e(i.suggest || "")}" maxlength="253" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="Your domain">`
      + `<button type="button" class="dp-btn" data-mp="create">Set up</button></div>`
      + `<div class="dp-muted" style="margin-top:4px">The AI then emails from this address instead of ${e(brandAddress(i))}.</div>${err}`;
  }

  if (v.status === "failed") {
    return html
      + `<div class="dp-head"><span class="dp-host">${e(v.address)}</span><span class="dp-pill dp-pill-action">Needs action</span></div>`
      + `<div class="dp-line">We couldn't find the records within 72 hours, so we stopped. The AI emails from ${e(brandAddress(i))}.</div>`
      + `<div class="dp-foot"><button type="button" class="dp-link" data-mp="retry" data-mp-domain-value="${e(v.domain)}" data-mp-local-value="${e(v.localPart)}">Try again</button>${remove}</div>${err}`;
  }

  if (v.removeOn) {
    return html
      + `<div class="dp-head"><span class="dp-host">${e(v.address)}</span><span class="dp-pill dp-pill-action">Paused</span></div>`
      + `<div class="dp-line">No card with auto-recharge, so the AI emails from ${e(brandAddress(i))}. Add one by ${e(when(v.removeOn))} or this goes. <a href="/billing" style="color:inherit">Billing</a></div>`
      + `<div class="dp-foot">${remove}</div>${err}`;
  }

  if (v.status === "verified") {
    html += `<div class="dp-head"><span class="dp-host">${e(v.address)}</span><span class="dp-pill dp-pill-live">Live</span></div>`
      + `<div class="dp-line">${v.isDefault ? "The AI sends its email from this address." : `The AI can send from any address at ${e(v.domain)}.`}</div>`
      + receivingLine(v, brandAddress(i));
    if (v.receivingPlanned && !v.receiving) html += steps(v);
    return html
      + `<div class="dp-form" style="margin-top:10px"><input class="dp-input" data-mp-local type="text" value="${e(v.localPart)}" maxlength="32" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="The part before the @" style="flex:0 1 120px">`
      + `<span style="align-self:center">@${e(v.domain)}</span><button type="button" class="dp-btn dp-btn-ghost" data-mp="local">Change</button></div>`
      + `<div class="dp-foot">${remove}</div>${err}`;
  }

  // Pending
  const cfHere = i.cloudflare && v.provider.key === "cloudflare";
  html += `<div class="dp-head"><span class="dp-host">${e(v.address)}</span><span class="dp-pill dp-pill-setting_up">Setting up</span></div>`
    + `<div class="dp-line">Waiting for the records. <span class="dp-muted">${v.checkedAt ? "Checked " + e(when(v.checkedAt)) + ". " : ""}</span><button type="button" class="dp-link" data-mp="check">Check now</button></div>`;
  if (cfHere) {
    html += `<div class="dp-box"><div class="dp-actions" style="margin-top:0"><a class="dp-btn dp-btn-cf" href="/api/domains/cloudflare/mail-start?company=${encodeURIComponent(i.companyId)}&amp;domain=${encodeURIComponent(v.domain)}">Connect with Cloudflare</a>`
      + `<span class="dp-muted">Records you already have stay as they are.</span></div></div>`
      + (steps(v) ? `<div class="dp-muted">Or add them by hand:</div>` : "");
  }
  html += steps(v) + receivingLine(v, brandAddress(i));
  if (v.giveUpAt) html += `<div class="dp-line dp-muted">Not verified by ${e(when(v.giveUpAt))}? Then we stop, and you can try again.</div>`;
  return html + `<div class="dp-foot">${remove}</div>${err}`;
}

/** Browser script for every .mail-panel: post, then reload. Plain ES5
 *  inside a template string (keep backslashes doubled). */
export const MAIL_PANEL_SCRIPT = `
(function() {
  var el = document.querySelector('.mail-panel');
  if (!el) return;
  var api = '/api/company/' + encodeURIComponent(el.getAttribute('data-company') || '') + '/mail-domain';
  function fail(msg, takeover) {
    var x = el.querySelector('[data-mp-err]');
    if (x) {
      x.textContent = msg || 'Something went wrong. Please try again.';
      // Another company's unverified claim: prove the domain with Cloudflare
      if (takeover && takeover.indexOf('/api/domains/cloudflare/mail-claim?') === 0) {
        var a = document.createElement('a');
        a.className = 'dp-btn dp-btn-cf'; a.href = takeover; a.textContent = 'Prove it with Cloudflare';
        var d = document.createElement('div'); d.style.marginTop = '6px'; d.appendChild(a); x.appendChild(d);
      }
    }
    busy(false);
  }
  function busy(on) { var b = el.querySelectorAll('button'); for (var i = 0; i < b.length; i++) b[i].disabled = on; }
  function reload() {
    var q = new URLSearchParams(location.search); q.delete('mail_cf');
    location.href = location.pathname + '?' + q.toString();
  }
  function send(method, path, body) {
    busy(true);
    fetch(api + path, { method: method, credentials: 'include', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined })
      .then(function(r) { return r.json().catch(function() { return { error: 'Something went wrong.' }; }); })
      .then(function(d) { if (d && d.error) fail(d.error, d.takeover); else reload(); }, function() { fail(); });
  }
  function val(sel) { var x = el.querySelector(sel); return x ? x.value.trim() : ''; }
  el.addEventListener('click', function(ev) {
    var t = ev.target.closest ? ev.target.closest('[data-mp],[data-mp-copy]') : null;
    if (!t || !el.contains(t)) return;
    var c = t.getAttribute('data-mp-copy');
    if (c !== null) {
      if (navigator.clipboard) navigator.clipboard.writeText(c).then(function() { var o = t.textContent; t.textContent = 'Copied'; setTimeout(function() { t.textContent = o; }, 1500); });
      return;
    }
    var a = t.getAttribute('data-mp');
    if (a === 'create') {
      if (!val('[data-mp-domain]')) return fail('Type your domain, for example mybusiness.com.');
      return send('POST', '', { domain: val('[data-mp-domain]'), localPart: val('[data-mp-local]') });
    }
    if (a === 'retry') return send('POST', '', { domain: t.getAttribute('data-mp-domain-value'), localPart: t.getAttribute('data-mp-local-value') });
    var dom = el.getAttribute('data-domain') || '';
    if (a === 'check') return send('POST', '/check', { domain: dom });
    if (a === 'local') return send('POST', '/local-part', { localPart: val('[data-mp-local]'), domain: dom });
    if (a === 'remove') {
      if (!confirm('Stop emailing from ' + dom + '? DNS records you added stay until you remove them.')) return;
      return send('DELETE', '?domain=' + encodeURIComponent(dom));
    }
  });
})();
`;
