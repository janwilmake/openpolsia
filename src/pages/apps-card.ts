// The "Apps" section of the dashboard (right column): each app with its live
// and preview links and when that version was deployed. Hidden while the
// company has no apps. appsCardHTML renders it on the server; APPS_SCRIPT
// holds the same renderer for the browser (refreshDashboard). Keep the two
// in sync.
import { escapeHtml } from "../types";

function when(iso?: string | null): string {
  return iso ? String(iso).slice(0, 16).replace("T", " ") : "";
}

function appUrl(protocol: string, baseDomain: string, slug: string, name: string, previewToken: string | null): string {
  return `${protocol}://${name}${previewToken ? `--preview-${previewToken}` : ""}--${slug}.${baseDomain}`;
}

export function appsCardHTML(apps: any[] | undefined, protocol: string, baseDomain: string, slug: string): string {
  if (!apps || !apps.length) return "";
  const items = apps
    .map((a) => {
      const name = escapeHtml(String(a.name));
      const kind = a.kind === "static" ? "website" : a.database ? "app with database" : "app";
      const link = (preview: boolean, label: string) =>
        `<a href="${escapeHtml(appUrl(protocol, baseDomain, slug, String(a.name), preview ? String(a.previewToken || "") : null))}" target="_blank" rel="noopener" class="item-link" style="display:inline;margin-right:12px">${label}</a>`;
      const live = a.production
        ? `${link(false, "Live")}<span class="item-meta" style="display:inline">${escapeHtml(when(a.production.created_at))}</span>`
        : `<span class="badge badge-todo">Not live yet</span>`;
      const off = a.disabled ? `<div class="item-meta" style="color:#c0392b">Turned off</div>` : "";
      const preview = a.preview && a.previewToken ? `${link(true, "Preview")}<span class="item-meta" style="display:inline">${escapeHtml(when(a.preview.created_at))}</span>` : "";
      return `<div class="section-item"><strong>${name}</strong> <span class="item-meta" style="display:inline">${escapeHtml(kind)}</span>
        <div style="font-size:13px;margin-top:4px">${live}</div>${preview ? `<div style="font-size:13px;margin-top:2px">${preview}</div>` : ""}${off}</div>`;
    })
    .join("");
  return `<div class="section apps-card"><h3>Apps</h3>${items}</div>`;
}

/** Browser version of appsCardHTML; uses esc(), PROTOCOL, BASE_DOMAIN and COMPANY_SLUG of the dashboard. */
export const APPS_SCRIPT = String.raw`
    function renderApps(apps) {
      if (!apps || !apps.length) return '';
      var when = function(iso) { return iso ? String(iso).slice(0, 16).replace('T', ' ') : ''; };
      var url = function(name, token) { return PROTOCOL + '://' + name + (token ? '--preview-' + token : '') + '--' + COMPANY_SLUG + '.' + BASE_DOMAIN; };
      return '<div class="section apps-card"><h3>Apps</h3>' + apps.map(function(a) {
        var kind = a.kind === 'static' ? 'website' : a.database ? 'app with database' : 'app';
        var link = function(preview, label) {
          return '<a href="' + esc(url(String(a.name), preview ? String(a.previewToken || '') : '')).replace(/"/g, '&quot;') + '" target="_blank" rel="noopener" class="item-link" style="display:inline;margin-right:12px">' + label + '</a>';
        };
        var live = a.production
          ? link(false, 'Live') + '<span class="item-meta" style="display:inline">' + esc(when(a.production.created_at)) + '</span>'
          : '<span class="badge badge-todo">Not live yet</span>';
        var off = a.disabled ? '<div class="item-meta" style="color:#c0392b">Turned off</div>' : '';
        var preview = a.preview && a.previewToken ? link(true, 'Preview') + '<span class="item-meta" style="display:inline">' + esc(when(a.preview.created_at)) + '</span>' : '';
        return '<div class="section-item"><strong>' + esc(String(a.name)) + '</strong> <span class="item-meta" style="display:inline">' + esc(kind) + '</span>'
          + '<div style="font-size:13px;margin-top:4px">' + live + '</div>' + (preview ? '<div style="font-size:13px;margin-top:2px">' + preview + '</div>' : '') + off + '</div>';
      }).join('') + '</div>';
    }
`;
