// "Connected agents" on the dashboard (third column, under Secrets): the
// owner's active MCP grants (a grant is the user's, mcp-oauth.ts; this panel goes
// in step 9 of research/mcp-only.md), one compact row each: client,
// last used, Revoke (one access level, so none is shown). With none, one line with the command that
// connects Claude Code; "How to connect" opens /mcp (public/mcp.html).
// Revoke posts to /api/mcp/grants/:id/revoke (the signed-in user's own
// grants, same-origin; worker.ts). Shown also without a company.
// agentsHTML renders on the server; AGENTS_SCRIPT has the same renderer for
// the browser (refreshDashboard). Keep the two in sync.
import { escapeHtml } from "../types";
import type { GrantListItem } from "../mcp-oauth";

export const CONNECT_COMMAND = "claude mcp add --transport http openpolsia https://openpolsia.com/mcp";
const HEAD = `<h3>Connected agents <a href="/mcp" class="show-all" target="_blank" rel="noopener">How to connect</a></h3>`;

export function agentsHTML(grants: GrantListItem[] | undefined): string {
  if (!grants) return "";
  const rows = grants.length
    ? grants
        .map(
          (g) =>
            `<div class="section-item agent-row"><span class="agent-name">${escapeHtml(g.client)}</span><span class="item-meta">${
              g.lastUsedAt ? `used <span class="local-time" data-at="${escapeHtml(g.lastUsedAt)}">${escapeHtml(g.lastUsedAt.slice(0, 10))}</span>` : "not used yet"
            }</span><button type="button" class="card-btn" data-grant="${escapeHtml(g.id)}" onclick="agentRevoke(this)">Revoke</button></div>`
        )
        .join("")
    : `<div class="section-item item-meta">None. <code class="agent-cmd">${escapeHtml(CONNECT_COMMAND)}</code></div>`;
  return `<div class="section agents">${HEAD}${rows}</div>`;
}

export const AGENTS_CSS = `
    #agents-box { padding-bottom: 24px; }
    .agent-row { display: flex; align-items: center; gap: 8px; }
    .agent-row .agent-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .agent-row .item-meta { margin-top: 0; white-space: nowrap; }
    .agent-cmd { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; word-break: break-all; user-select: all; }`;

// Browser code (ES5). Uses COMPANY_ID and refreshDashboard() (no company: a reload).
export const AGENTS_SCRIPT = String.raw`
    var AGENTS_HEAD = ${JSON.stringify(HEAD)};
    // As escapeHtml (types.ts), so both sides give the same HTML
    function agentEsc(s) {
      return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }
    function renderAgents(grants) {
      if (!grants) return '';
      var rows = grants.length
        ? grants.map(function(g) {
            return '<div class="section-item agent-row"><span class="agent-name">' + agentEsc(g.client) + '</span><span class="item-meta">'
              + (g.lastUsedAt ? 'used <span class="local-time" data-at="' + agentEsc(g.lastUsedAt) + '">' + agentEsc(String(g.lastUsedAt).slice(0, 10)) + '</span>' : 'not used yet')
              + '</span><button type="button" class="card-btn" data-grant="' + agentEsc(g.id) + '" onclick="agentRevoke(this)">Revoke</button></div>';
          }).join('')
        : '<div class="section-item item-meta">None. <code class="agent-cmd">' + agentEsc(${JSON.stringify(CONNECT_COMMAND)}) + '</code></div>';
      return '<div class="section agents">' + AGENTS_HEAD + rows + '</div>';
    }
    function agentRevoke(btn) {
      var id = btn.getAttribute('data-grant');
      if (!id || !confirm('Revoke this agent? It stops working at once.')) return;
      btn.disabled = true;
      fetch('/api/mcp/grants/' + encodeURIComponent(id) + '/revoke', { method: 'POST', credentials: 'include' })
        .then(function() { if (COMPANY_ID) refreshDashboard(); else location.reload(); })
        .catch(function() { btn.disabled = false; });
    }
`;
