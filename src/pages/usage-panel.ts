// Usage, the last row of the dashboard's Business section (usage.ts
// UsageStatus): one line, "Usage this month: $X of $20" (the plan's budget),
// amber from 80%, red and "Paused for this month" once reached; under it, in
// small type, the top apps and the kind of use that cost most.
// Founders don't set the budget: it is the plan's (server-side, usage.ts;
// the admin API can change it). usageHTML renders it on the server;
// USAGE_SCRIPT has the same renderer for the browser (refreshDashboard).
// Keep the two in sync (check:dashboard compares them).
import { escapeHtml } from "../types";
import type { UsageStatus } from "../usage";

function money(n: number): string {
  return n >= 100 ? "$" + n.toFixed(0) : n >= 0.01 || n === 0 ? "$" + n.toFixed(2) : "less than $0.01";
}

export function usageHTML(u: UsageStatus | null | undefined): string {
  if (!u) return "";
  const state = u.reached ? " use-full" : u.warn ? " use-warn" : "";
  const paused = u.reached ? `<div class="use-line${state}">Paused for this month</div>` : "";
  const apps = u.apps.slice(0, 3);
  const top = apps.length
    ? `<div class="use-sub">Top apps: ${apps.map((a) => `${escapeHtml(a.app)} ${escapeHtml(money(a.usd))}`).join(", ")}</div>`
    : "";
  const driver = u.metrics[0] && u.metrics[0].usd > 0
    ? `<div class="use-sub">Costs most: ${escapeHtml(u.metrics[0].label)} ${escapeHtml(money(u.metrics[0].usd))}</div>`
    : "";
  return `<div class="usage-card"><div class="section-item"><div class="use-line${state}">Usage this month: <strong>${escapeHtml(money(u.cost))}</strong> of ${escapeHtml(money(u.cap))}</div>${paused}${top}${driver}</div></div>`;
}

export const USAGE_CSS = `
    .use-sub { font-size: 12px; color: var(--muted); line-height: 1.5; }
    .use-line { font-size: 13px; line-height: 1.6; }
    .use-line.use-warn { color: #b70; }
    .use-line.use-full { color: #c33; }`;

// Browser code (ES5).
export const USAGE_SCRIPT = String.raw`
    function useEsc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
    function useMoney(n) { return n >= 100 ? '$' + n.toFixed(0) : n >= 0.01 || n === 0 ? '$' + n.toFixed(2) : 'less than $0.01'; }
    function renderUsage(u) {
      if (!u) return '';
      var state = u.reached ? ' use-full' : u.warn ? ' use-warn' : '';
      var paused = u.reached ? '<div class="use-line' + state + '">Paused for this month</div>' : '';
      var apps = u.apps.slice(0, 3);
      var top = apps.length
        ? '<div class="use-sub">Top apps: ' + apps.map(function(a) { return useEsc(a.app) + ' ' + useEsc(useMoney(a.usd)); }).join(', ') + '</div>'
        : '';
      var driver = u.metrics[0] && u.metrics[0].usd > 0
        ? '<div class="use-sub">Costs most: ' + useEsc(u.metrics[0].label) + ' ' + useEsc(useMoney(u.metrics[0].usd)) + '</div>'
        : '';
      return '<div class="usage-card"><div class="section-item"><div class="use-line' + state + '">Usage this month: <strong>' + useEsc(useMoney(u.cost)) + '</strong> of ' + useEsc(useMoney(u.cap)) + '</div>' + paused + top + driver + '</div></div>';
    }`;
