// The Email box of the dashboard (second column, under "Needs you"): the
// three newest emails of the company inbox and a link to the emails page.
// emailBoxHTML renders it on the server, EMAIL_BOX_SCRIPT's renderEmailBox
// in the browser; they must give the same HTML (scripts/check-dashboard.mjs).
import { escapeHtml } from "../types";

const e = (v: unknown) => escapeHtml(String(v == null ? "" : v));

export function emailBoxHTML(emails: any[] | undefined, cId: string): string {
  const list = (emails || []).slice(0, 3);
  const manage = `<a href="/dashboard/${e(cId)}/emails" class="show-all">Manage →</a>`;
  if (!list.length) return `<div class="section email-box"><h3>Email ${manage}</h3><div class="section-item" style="color:#aaa">No email yet</div></div>`;
  return `<div class="section email-box"><h3>Email ${manage}</h3>${list
    .map((m) => {
      const out = /@openpolsia\.(com|app)$/.test(String(m.from_addr).toLowerCase());
      return `<div class="section-item"><a href="/dashboard/${e(cId)}/emails#${e(m.id)}" class="item-link"><span class="email-dir">${out ? "→" : "←"}</span> <strong>${e(m.subject)}</strong><div class="item-meta">${out ? "To" : "From"}: ${e(out ? m.to_addr : m.from_addr)}</div></a></div>`;
    })
    .join("")}</div>`;
}

export const EMAIL_BOX_SCRIPT = String.raw`
    function renderEmailBox(emails, cId) {
      var e = function(v) { return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); };
      var list = (emails || []).slice(0, 3);
      var manage = '<a href="/dashboard/' + e(cId) + '/emails" class="show-all">Manage →</a>';
      if (!list.length) return '<div class="section email-box"><h3>Email ' + manage + '</h3><div class="section-item" style="color:#aaa">No email yet</div></div>';
      return '<div class="section email-box"><h3>Email ' + manage + '</h3>' + list.map(function(m) {
        var out = /@openpolsia\.(com|app)$/.test(String(m.from_addr).toLowerCase());
        return '<div class="section-item"><a href="/dashboard/' + e(cId) + '/emails#' + e(m.id) + '" class="item-link"><span class="email-dir">' + (out ? '→' : '←') + '</span> <strong>' + e(m.subject) + '</strong><div class="item-meta">' + (out ? 'To' : 'From') + ': ' + e(out ? m.to_addr : m.from_addr) + '</div></a></div>';
      }).join('') + '</div>';
    }
`;
