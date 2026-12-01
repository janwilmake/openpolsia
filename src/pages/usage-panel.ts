// The dashboard's "Usage this month" panel (usage.ts UsageStatus): what the
// apps cost so far against the monthly budget, the apps and the kind of use
// that cost most, and the owner's budget setting (only the owner reaches
// it: POST /api/company/:id/usage/budget). usageHTML renders it on the
// server; USAGE_SCRIPT has the same renderer for the browser
// (refreshDashboard). Keep the two in sync (check:dashboard compares them).
import { escapeHtml } from "../types";
import type { UsageStatus } from "../usage";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function money(n: number): string {
  return n >= 100 ? "$" + n.toFixed(0) : n >= 0.01 || n === 0 ? "$" + n.toFixed(2) : "less than $0.01";
}
function dayOf(iso: string): string {
  const d = new Date(iso);
  return d.getUTCDate() + " " + MONTHS[d.getUTCMonth()];
}

export function usageHTML(u: UsageStatus | null | undefined): string {
  if (!u) return "";
  const pct = Math.min(100, Math.round(u.ratio * 100));
  const state = u.reached ? " use-full" : u.warn ? " use-warn" : "";
  const note = u.reached
    ? `Paused: your apps don&#39;t run until ${escapeHtml(dayOf(u.resetsAt))}, or until you raise the budget. Your website&#39;s pages and files stay online.`
    : `Starts again on ${escapeHtml(dayOf(u.resetsAt))}. At 100% your apps pause until then.`;
  const apps = u.apps.slice(0, 3);
  const top = apps.length
    ? `<div class="section-item"><div class="use-title">Top apps</div>${apps.map((a) => `<div class="use-line">${escapeHtml(a.app)} · ${escapeHtml(money(a.usd))}</div>`).join("")}</div>`
    : "";
  const driver = u.metrics[0] && u.metrics[0].usd > 0
    ? `<div class="section-item"><div class="use-title">What costs most</div><div class="use-line">${escapeHtml(u.metrics[0].label)} · ${escapeHtml(money(u.metrics[0].usd))}</div></div>`
    : "";
  return `<div class="section usage-card"><h3>Usage this month</h3>
    <div class="section-item"><div class="use-row"><span>Cost so far</span><span><strong>${escapeHtml(money(u.cost))}</strong> of ${escapeHtml(money(u.cap))}</span></div><div class="use-bar"><div class="use-fill${state}" style="width:${pct}%"></div></div><div class="item-meta">${note}</div></div>${top}${driver}
    <div class="section-item"><div class="use-title">Monthly budget</div><div class="use-start"><span>$</span><input type="number" id="usage-budget" class="use-input" min="1" max="${u.capMax}" step="1" value="${u.cap}" aria-label="Monthly budget in dollars"><button type="button" class="card-btn" onclick="usageSaveBudget(this)">Save</button></div><div class="item-meta">What your apps may cost a month: up to $${u.capMax} for now (higher budgets come later). Only you can change it.</div><div class="card-error" id="usage-error" style="display:none"></div></div></div>`;
}

export const USAGE_CSS = `
    .use-row { display: flex; justify-content: space-between; font-size: 13px; padding: 2px 0; }
    .use-title { font-size: 12px; color: var(--muted); margin-bottom: 4px; }
    .use-line { font-size: 13px; line-height: 1.6; }
    .use-bar { height: 6px; background: var(--line); border-radius: 3px; overflow: hidden; margin: 6px 0; }
    .use-fill { height: 100%; background: #3a7; }
    .use-fill.use-warn { background: #d90; }
    .use-fill.use-full { background: #c33; }
    .use-start { display: flex; gap: 6px; align-items: center; font-size: 13px; }
    .use-input { width: 80px; padding: 4px 6px; border: 1px solid var(--line); border-radius: 4px; background: var(--bg); color: var(--fg); font-size: 12px; }`;

// Browser code (ES5). Uses COMPANY_ID.
export const USAGE_SCRIPT = String.raw`
    var USE_MONTHS = ${JSON.stringify(MONTHS)};
    function useEsc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
    function useMoney(n) { return n >= 100 ? '$' + n.toFixed(0) : n >= 0.01 || n === 0 ? '$' + n.toFixed(2) : 'less than $0.01'; }
    function useDay(iso) { var d = new Date(iso); return d.getUTCDate() + ' ' + USE_MONTHS[d.getUTCMonth()]; }
    function renderUsage(u) {
      if (!u) return '';
      var pct = Math.min(100, Math.round(u.ratio * 100));
      var state = u.reached ? ' use-full' : u.warn ? ' use-warn' : '';
      var note = u.reached
        ? 'Paused: your apps don&#39;t run until ' + useEsc(useDay(u.resetsAt)) + ', or until you raise the budget. Your website&#39;s pages and files stay online.'
        : 'Starts again on ' + useEsc(useDay(u.resetsAt)) + '. At 100% your apps pause until then.';
      var apps = u.apps.slice(0, 3);
      var top = apps.length
        ? '<div class="section-item"><div class="use-title">Top apps</div>' + apps.map(function(a) { return '<div class="use-line">' + useEsc(a.app) + ' · ' + useEsc(useMoney(a.usd)) + '</div>'; }).join('') + '</div>'
        : '';
      var driver = u.metrics[0] && u.metrics[0].usd > 0
        ? '<div class="section-item"><div class="use-title">What costs most</div><div class="use-line">' + useEsc(u.metrics[0].label) + ' · ' + useEsc(useMoney(u.metrics[0].usd)) + '</div></div>'
        : '';
      return '<div class="section usage-card"><h3>Usage this month</h3>\n'
        + '    <div class="section-item"><div class="use-row"><span>Cost so far</span><span><strong>' + useEsc(useMoney(u.cost)) + '</strong> of ' + useEsc(useMoney(u.cap)) + '</span></div><div class="use-bar"><div class="use-fill' + state + '" style="width:' + pct + '%"></div></div><div class="item-meta">' + note + '</div></div>' + top + driver + '\n'
        + '    <div class="section-item"><div class="use-title">Monthly budget</div><div class="use-start"><span>$</span><input type="number" id="usage-budget" class="use-input" min="1" max="' + u.capMax + '" step="1" value="' + u.cap + '" aria-label="Monthly budget in dollars"><button type="button" class="card-btn" onclick="usageSaveBudget(this)">Save</button></div><div class="item-meta">What your apps may cost a month: up to $' + u.capMax + ' for now (higher budgets come later). Only you can change it.</div><div class="card-error" id="usage-error" style="display:none"></div></div></div>';
    }
    function usageSaveBudget(btn) {
      var input = document.getElementById('usage-budget');
      var err = document.getElementById('usage-error');
      if (!input) return;
      btn.disabled = true;
      fetch('/api/company/' + COMPANY_ID + '/usage/budget', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ usd: Number(input.value) }) })
        .then(function(r) { return r.json(); })
        .then(function(data) {
          btn.disabled = false;
          if (data.error) { if (err) { err.textContent = data.error; err.style.display = ''; } return; }
          var box = document.getElementById('usage-box');
          if (box) box.innerHTML = renderUsage(data.usage);
        })
        .catch(function() { btn.disabled = false; if (err) { err.textContent = 'Not saved. Try again.'; err.style.display = ''; } });
    }`;
