// The left panel of the dashboard: tabs Tasks | Routines | Documents.
// - Tasks: one-off tasks, title and status only; done ones folded away.
// - Routines: tasks with a recurrence, with their schedule and an on/off
//   switch (POST /api/company/:id/tasks/:taskId/toggle, see routines.ts).
// - Documents: titles grouped by folder (images too, like any document);
//   a big folder folds away. A folder that a Git repo mirrors has a small
//   "repo" link to its page on the repos host (<slug>-repos.openpolsia.com,
//   see repos-host.ts); a "Repos" link at the top when there is a repo. The
//   links go through /repos-login, so the founder arrives signed in there
//   (a private repo's page is "not found" without that).
//   Below the documents, Files: the company files in R2 (files.ts) with
//   size, date and a download link (an owner-only route that sends it as an
//   attachment), an upload button (into uploads/) and a delete button, and
//   per live app its live files (download links), folded.
// The *PaneHTML functions render on the server; SIDE_PANEL_SCRIPT holds the
// same renderers for the browser (refreshDashboard) plus the handlers. Keep
// the two in sync: they must give the same HTML for the same data.
import { escapeHtml } from "../types";
import { MAX_FILE_BYTES } from "../files";

const esc = (v: unknown) => escapeHtml(String(v == null ? "" : v));

const STATUS_LABEL: Record<string, string> = {
  todo: "To do",
  in_progress: "Running",
  failed: "Failed",
  completed: "Done",
  rejected: "Rejected",
};
const isDone = (s: string) => s === "completed" || s === "rejected";
const EVERY: Record<string, string> = { hourly: "Every hour", daily: "Every day", weekly: "Every week" };
const MAX_DONE = 50;

/** A task OpenPolsia support made from the admin API (see admin.ts) */
const SUPPORT_MARK = ' <span class="task-via">via OpenPolsia support</span>';

function taskRow(t: any, cId: string): string {
  const s = String(t.status || "");
  return `<li><a class="task-row" href="/dashboard/${cId}/tasks#${esc(t.id)}"><span class="task-title">${esc(t.title)}${t.source === "support" ? SUPPORT_MARK : ""}</span><span class="badge badge-${esc(s)}">${esc(STATUS_LABEL[s] || s.replace(/_/g, " "))}</span></a></li>`;
}

export function tasksPaneHTML(tasks: any[] | undefined, cId: string): string {
  const list = (tasks || []).filter((t) => !t.recurrence);
  const active = list.filter((t) => !isDone(String(t.status)));
  const done = list.filter((t) => isDone(String(t.status)));
  let html = "";
  if (!list.length) {
    html += `<div class="pane-empty">No tasks yet. Ask in the chat and they show up here.</div>`;
  } else {
    html += active.length
      ? `<ul class="task-list">${active.map((t) => taskRow(t, cId)).join("")}</ul>`
      : `<div class="pane-empty">Nothing in progress right now.</div>`;
    if (done.length) {
      html += `<details class="pane-group" data-key="tasks-done"><summary>Completed (${done.length})</summary><ul class="task-list">${done
        .slice(0, MAX_DONE)
        .map((t) => taskRow(t, cId))
        .join("")}</ul>${done.length > MAX_DONE ? `<a class="pane-link" href="/dashboard/${cId}/tasks">All ${done.length} on the tasks page →</a>` : ""}</details>`;
    }
  }
  return html + `<a class="pane-link" href="/dashboard/${cId}/tasks">Open the tasks page →</a>`;
}

function routineRow(t: any, cId: string): string {
  const id = esc(t.id);
  const paused = Number(t.paused) === 1;
  const at = t.next_run_at ? String(t.next_run_at) : "";
  const when = paused
    ? "Paused"
    : t.status === "in_progress"
      ? "Running now"
      : at
        ? `next: <span class="local-time" data-next="1" data-at="${esc(at)}">${esc(at.slice(0, 16).replace("T", " "))} UTC</span>`
        : "next: soon";
  return `<li class="routine-row${paused ? " is-paused" : ""}" id="routine-${id}"><div class="routine-main"><a class="routine-title" href="/dashboard/${cId}/tasks#${id}">${esc(t.title)}</a><div class="routine-when">${esc(EVERY[t.recurrence] || t.recurrence)} &middot; ${when}</div><div class="card-error" id="routine-error-${id}" style="display:none"></div></div><button type="button" class="switch" role="switch" aria-checked="${paused ? "false" : "true"}" aria-label="${esc(t.title)}" title="${paused ? "Off: click to turn on" : "On: click to pause"}" data-task="${id}" onclick="toggleRoutine(this)"><span class="switch-knob"></span></button></li>`;
}

export function routinesPaneHTML(tasks: any[] | undefined, cId: string): string {
  const list = (tasks || []).filter((t) => t.recurrence);
  if (!list.length) return `<div class="pane-empty">No routines yet. Ask in the chat, for example: every Monday, send me a short update.</div>`;
  return `<ul class="routine-list">${list.map((t) => routineRow(t, cId)).join("")}</ul><div class="pane-note">A routine that is off doesn&#39;t run and uses no credits.</div>`;
}

/** A folder name: letters (any language), digits, ".", "_" and "-"; no
 *  spaces, parentheses or other free text */
const FOLDER_SEGMENT = /^[\p{L}\p{N}._-]+$/u;

/** Folder of a document, images included: "" (top level), "apps/<name>/"
 *  or any other first folder. Deeper paths stay in the name
 *  (apps/site/images/hero.jpg is "images/hero.jpg" in "apps/site/"). Only a
 *  real path makes a folder: a title like "Plan (v2/final)" stays whole at
 *  the top level. */
function docFolder(title: string): string {
  const parts = title.split("/");
  if (parts.length < 2 || !FOLDER_SEGMENT.test(parts[0])) return "";
  if (parts[0] === "apps" && parts.length > 2 && FOLDER_SEGMENT.test(parts[1])) return "apps/" + parts[1] + "/";
  return parts[0] + "/";
}

function folderRank(f: string): number {
  return f === "" ? 0 : f === "apps/site/" ? 1 : f.indexOf("apps/") === 0 ? 2 : 5;
}

/** A folder with more documents than this is folded (details) */
const MAX_OPEN_FOLDER = 12;

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** A page of the repos host, through the owner sign-in (`login` is
 *  /repos-login?slug=<slug>; "" is the list of repos). */
const repoHref = (login: string, name: string) => login + "&r=" + encodeURIComponent("/" + name);

/** The "repo" links of the repos in one list (the repo's name when there
 *  are several). */
function repoLinks(list: any[], base: string): string {
  return list
    .map((r) => `<a class="doc-repo" href="${esc(repoHref(base, r.name))}" title="${esc("Repo " + r.name)}">${list.length > 1 ? esc(r.name) : "repo"}</a>`)
    .join("");
}

/** Bytes for people: "512 B", "12 KB", "3.4 MB", "1 GB" */
function fileSize(n: unknown): string {
  const b = Number(n) || 0;
  if (b < 1024) return b + " B";
  if (b < 1024 * 1024) return Math.round(b / 1024) + " KB";
  if (b < 1024 * 1024 * 1024) return Math.round((b / 1024 / 1024) * 10) / 10 + " MB";
  return Math.round((b / 1024 / 1024 / 1024) * 10) / 10 + " GB";
}

/** A file's download link (the owner route; each part %-encoded) */
function fileHref(cId: string, base: string, path: string): string {
  return "/api/company/" + cId + "/files/" + base + String(path).split("/").map(encodeURIComponent).join("/");
}

function fileRow(f: any, cId: string, base: string, del: boolean): string {
  const path = String(f.path);
  return `<li class="file-row"><a class="file-link" href="${esc(fileHref(cId, base, path))}" download title="${esc(path)}">${esc(path)}</a><span class="file-meta">${esc(fileSize(f.size))} &middot; ${esc(String(f.uploaded || "").slice(0, 10))}</span>${
    del ? `<button type="button" class="file-del" data-path="${esc(path)}" title="Delete" aria-label="${esc("Delete " + path)}" onclick="deleteCompanyFile(this)">&times;</button>` : ""
  }</li>`;
}

/** Files: the company's (download, delete, upload) and each live app's
 *  live files. Nothing when files aren't available (no summary). */
export function filesSectionHTML(files: any, cId: string): string {
  if (!files) return "";
  const company: any[] = files.company || [];
  const apps: any[] = files.apps || [];
  const list = company.length
    ? `<ul class="file-list">${company.map((f) => fileRow(f, cId, "", true)).join("")}</ul>${files.companyTruncated ? `<div class="pane-note">Showing the first ${company.length}.</div>` : ""}`
    : `<div class="pane-note">No files yet. PDFs, spreadsheets, zips and other files the AI makes for you, and files you upload, appear here.</div>`;
  const appGroups = apps
    .map(
      (a) =>
        `<details class="pane-group file-app" data-key="${esc("files-app-" + a.app)}"><summary>${esc(a.app)}: live files (${(a.files || []).length}${a.truncated ? "+" : ""})</summary><ul class="file-list">${(a.files || [])
          .map((f: any) => fileRow(f, cId, "apps/" + encodeURIComponent(String(a.app)) + "/production/", false))
          .join("")}</ul></details>`
    )
    .join("");
  return `<div class="files-box" id="files-box"><div class="doc-folder-name files-head">Files<span class="files-usage">${esc(fileSize(files.usedBytes))} of ${esc(fileSize(files.quotaBytes))}</span></div>${list}${appGroups}<label class="file-upload">Upload a file<input type="file" class="file-input" onchange="uploadCompanyFile(this)"></label><div class="files-status" id="files-status" style="display:none"></div></div>`;
}

/** The Documents pane. `repos` (name, folder) and `reposLogin`
 *  (/repos-login?slug=<slug>, see repos-host.ts) add the repo links. */
export function documentsPaneHTML(documents: any[] | undefined, cId: string, repos?: any[], reposLogin?: string, files?: any): string {
  const docs = documents || [];
  const groups: Record<string, any[]> = {};
  for (const d of docs) {
    const f = docFolder(String(d.title));
    (groups[f] = groups[f] || []).push(d);
  }
  // Repos by the folder group they belong to; the repo of all documents
  // goes to the top. A repo whose folder has no documents (left empty, or
  // deeper than a group) gets no link here: the Repos page lists it
  const byFolder: Record<string, any[]> = {};
  const top: any[] = [];
  for (const r of reposLogin ? repos || [] : []) {
    const f = r.folder ? String(r.folder) + "/" : "";
    if (f && groups[f]) (byFolder[f] = byFolder[f] || []).push(r);
    else if (!f) top.push(r);
  }
  const base = reposLogin || "";
  const head = base && (repos || []).length
    ? `<div class="doc-repos"><a class="doc-repos-link" href="${esc(repoHref(base, ""))}">Repos</a>${top
        .map((r) => `<span class="doc-repo-at">${r.folder ? esc(r.folder + "/") : "All documents"}${repoLinks([r], base)}</span>`)
        .join("")}</div>`
    : "";
  const filesBox = filesSectionHTML(files, cId);
  if (!docs.length) return head + `<div class="pane-empty">No documents yet.</div>` + filesBox + `<a class="pane-link" href="/dashboard/${cId}/documents">Open documents →</a>`;
  const folders = Object.keys(groups).sort((a, b) => folderRank(a) - folderRank(b) || cmp(a, b));
  const html = folders
    .map((f) => {
      const items = groups[f]
        .map((d) => {
          const title = String(d.title);
          return { d, name: title.slice(f.length) };
        })
        .sort((a, b) => cmp(a.name.toLowerCase(), b.name.toLowerCase()) || cmp(a.name, b.name))
        .map(({ d, name }) => `<li><a class="doc-row" href="/dashboard/${cId}/documents#${esc(d.id)}" title="${esc(d.title)}">${esc(name)}</a></li>`)
        .join("");
      const ul = `<ul class="doc-list">${items}</ul>`;
      if (f === "") return ul;
      const links = byFolder[f] ? repoLinks(byFolder[f], base) : "";
      if (groups[f].length > MAX_OPEN_FOLDER) return `<details class="pane-group doc-folder" data-key="${esc("docs-" + f)}"><summary class="doc-folder-name">${esc(f)} (${groups[f].length})${links}</summary>${ul}</details>`;
      return `<div class="doc-folder"><div class="doc-folder-name">${esc(f)}${links}</div>${ul}</div>`;
    })
    .join("");
  return head + html + filesBox + `<a class="pane-link" href="/dashboard/${cId}/documents">Open documents →</a>`;
}

const TABS = [
  ["tasks", "Tasks"],
  ["routines", "Routines"],
  ["documents", "Documents"],
];

/** The whole left panel (tab bar and the three panes). Only the panes are
 *  re-rendered in the browser. `reposLogin`: /repos-login?slug=<slug>. */
export function sidePanelHTML(data: any, cId: string, reposLogin?: string): string {
  const panes: Record<string, string> = {
    tasks: tasksPaneHTML(data.tasks, cId),
    routines: routinesPaneHTML(data.tasks, cId),
    documents: documentsPaneHTML(data.documents, cId, data.repos, reposLogin, data.files),
  };
  return `<aside class="side" id="side-panel">
      <div class="tabs" role="tablist">${TABS.map(
        ([k, label], i) =>
          `<button type="button" role="tab" class="tab" id="tab-btn-${k}" aria-controls="tab-${k}" aria-selected="${i === 0 ? "true" : "false"}" onclick="showTab('${k}')">${label}</button>`
      ).join("")}</div>
      ${TABS.map(([k], i) => `<div class="tab-pane" id="tab-${k}" role="tabpanel" aria-labelledby="tab-btn-${k}"${i === 0 ? "" : " hidden"}>${panes[k]}</div>`).join("\n      ")}
    </aside>
    <script>
      // Tabs switch in the browser; the last one is remembered
      function showTab(name) {
        var tabs = ['tasks', 'routines', 'documents'];
        if (tabs.indexOf(name) === -1) name = 'tasks';
        tabs.forEach(function(k) {
          var pane = document.getElementById('tab-' + k), btn = document.getElementById('tab-btn-' + k);
          if (pane) pane.hidden = k !== name;
          if (btn) btn.setAttribute('aria-selected', k === name ? 'true' : 'false');
        });
        try { localStorage.setItem('dashTab', name); } catch (e) {}
      }
      (function() { try { var t = localStorage.getItem('dashTab'); if (t && t !== 'tasks') showTab(t); } catch (e) {} })();
    </script>`;
}

export const SIDE_PANEL_CSS = `
    .side { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; }
    .tabs { display: flex; gap: 2px; position: sticky; top: 0; background: var(--bg); z-index: 1; padding: 12px 16px 0; border-bottom: 1px solid var(--line); }
    .tab { flex: 1; background: none; border: none; border-bottom: 2px solid transparent; padding: 8px 4px 9px; margin-bottom: -1px; font: 600 13px -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; color: var(--muted); cursor: pointer; }
    .tab:hover { color: var(--fg); }
    .tab[aria-selected="true"] { color: var(--fg); border-bottom-color: var(--fg); }
    .tab:focus-visible, .switch:focus-visible { outline: 2px solid #2980b9; outline-offset: 2px; }
    .tab-pane { padding: 8px 16px 24px; }
    .tab-pane ul { list-style: none; }
    .pane-empty { color: var(--muted); font-size: 13px; line-height: 1.5; padding: 12px 0; }
    .pane-note { color: var(--muted); font-size: 12px; line-height: 1.5; padding: 10px 0 0; }
    .pane-link { display: block; font-size: 12px; color: var(--muted); text-decoration: none; padding: 12px 0 0; }
    .pane-link:hover { color: var(--fg); text-decoration: underline; }
    .pane-group { margin-top: 10px; }
    .pane-group > summary { cursor: pointer; font-size: 12px; font-weight: 600; color: var(--muted); padding: 6px 0; user-select: none; }
    .pane-group > summary:hover { color: var(--fg); }
    .task-row, .doc-row { display: flex; align-items: center; gap: 8px; justify-content: space-between; padding: 7px 8px; margin: 0 -8px; border-radius: 6px; color: var(--fg); text-decoration: none; font-size: 13px; line-height: 1.35; }
    .task-row:hover, .doc-row:hover { background: var(--hover); }
    .task-title { min-width: 0; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; word-break: break-word; }
    .task-row .badge { flex: none; }
    .task-via { color: var(--muted); font-size: 11px; white-space: nowrap; }
    .doc-row { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .doc-folder { margin-top: 10px; }
    .doc-folder-name { font-size: 12px; font-weight: 600; color: var(--muted); padding: 4px 0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .doc-folder .doc-row, .pane-group .doc-row { padding-left: 18px; }
    .doc-repos { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; font-size: 12px; color: var(--muted); padding: 8px 0 2px; }
    .doc-repos-link { font-weight: 600; color: var(--fg); text-decoration: none; }
    .doc-repos-link:hover { text-decoration: underline; }
    .doc-repo-at { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .doc-repo { display: inline-block; margin-left: 6px; padding: 0 6px; border: 1px solid var(--line); border-radius: 8px; font: 500 11px/16px -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; color: var(--muted); text-decoration: none; vertical-align: 1px; }
    .doc-repo:hover { color: var(--fg); border-color: var(--muted); }
    .files-box { margin-top: 18px; padding-top: 10px; border-top: 1px solid var(--line-soft); }
    .files-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
    .files-usage { font-weight: 400; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; }
    .file-row { display: flex; align-items: center; gap: 8px; padding: 5px 0; font-size: 13px; line-height: 1.35; }
    .file-link { flex: 1; min-width: 0; color: var(--fg); text-decoration: none; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .file-link:hover { text-decoration: underline; }
    .file-meta { flex: none; font-size: 11px; color: var(--muted); }
    .file-del { flex: none; background: none; border: none; color: var(--muted); cursor: pointer; font-size: 15px; line-height: 1; padding: 0 2px; }
    .file-del:hover { color: #c0392b; }
    .file-app > summary { font-weight: 500; }
    .file-upload { display: inline-block; margin-top: 10px; padding: 5px 10px; border: 1px solid var(--line); border-radius: 6px; font-size: 12px; color: var(--fg); cursor: pointer; }
    .file-upload:hover { border-color: var(--muted); }
    .file-input { display: none; }
    .files-status { font-size: 12px; color: var(--muted); padding-top: 6px; line-height: 1.4; }
    .files-status.is-error { color: #c0392b; }
    .routine-row { display: flex; align-items: center; gap: 12px; padding: 10px 0; border-bottom: 1px solid var(--line-soft); }
    .routine-row:last-child { border-bottom: none; }
    .routine-main { flex: 1; min-width: 0; }
    .routine-title { color: var(--fg); text-decoration: none; font-size: 13px; font-weight: 600; line-height: 1.35; word-break: break-word; }
    .routine-title:hover { text-decoration: underline; }
    .routine-when { font-size: 12px; color: var(--muted); margin-top: 2px; }
    .routine-row.is-paused .routine-title { color: var(--muted); }
    .switch { flex: none; position: relative; width: 40px; height: 24px; border-radius: 12px; border: none; background: var(--switch-off); cursor: pointer; transition: background 0.2s; padding: 0; }
    .switch[aria-checked="true"] { background: #34c759; }
    .switch:disabled { opacity: 0.6; cursor: default; }
    .switch-knob { position: absolute; top: 2px; left: 2px; width: 20px; height: 20px; border-radius: 50%; background: #fff; box-shadow: 0 1px 3px rgba(0,0,0,0.3); transition: transform 0.2s; }
    .switch[aria-checked="true"] .switch-knob { transform: translateX(16px); }
    @media (prefers-reduced-motion: reduce) { .switch, .switch-knob { transition: none; } }`;

// Browser code (ES5, no template literals). Uses COMPANY_ID and
// refreshDashboard() from the dashboard script. sideEsc() escapes exactly
// like escapeHtml() on the server, so both renderers give the same HTML.
export const SIDE_PANEL_SCRIPT = String.raw`
    function sideEsc(v) {
      return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }
    var SIDE_STATUS = { todo: 'To do', in_progress: 'Running', failed: 'Failed', completed: 'Done', rejected: 'Rejected' };
    var SIDE_EVERY = { hourly: 'Every hour', daily: 'Every day', weekly: 'Every week' };
    function sideDone(s) { return s === 'completed' || s === 'rejected'; }
    function sideTaskRow(t, cId) {
      var s = String(t.status || '');
      return '<li><a class="task-row" href="/dashboard/' + cId + '/tasks#' + sideEsc(t.id) + '"><span class="task-title">' + sideEsc(t.title) + (t.source === 'support' ? ' <span class="task-via">via OpenPolsia support</span>' : '') + '</span><span class="badge badge-' + sideEsc(s) + '">' + sideEsc(SIDE_STATUS[s] || s.replace(/_/g, ' ')) + '</span></a></li>';
    }
    function renderTasksPane(tasks, cId) {
      var list = (tasks || []).filter(function(t) { return !t.recurrence; });
      var active = list.filter(function(t) { return !sideDone(String(t.status)); });
      var done = list.filter(function(t) { return sideDone(String(t.status)); });
      var row = function(t) { return sideTaskRow(t, cId); };
      var html = '';
      if (!list.length) {
        html += '<div class="pane-empty">No tasks yet. Ask in the chat and they show up here.</div>';
      } else {
        html += active.length
          ? '<ul class="task-list">' + active.map(row).join('') + '</ul>'
          : '<div class="pane-empty">Nothing in progress right now.</div>';
        if (done.length) {
          html += '<details class="pane-group" data-key="tasks-done"><summary>Completed (' + done.length + ')</summary><ul class="task-list">' + done.slice(0, 50).map(row).join('') + '</ul>'
            + (done.length > 50 ? '<a class="pane-link" href="/dashboard/' + cId + '/tasks">All ' + done.length + ' on the tasks page →</a>' : '') + '</details>';
        }
      }
      return html + '<a class="pane-link" href="/dashboard/' + cId + '/tasks">Open the tasks page →</a>';
    }
    function sideRoutineRow(t, cId) {
      var id = sideEsc(t.id);
      var paused = Number(t.paused) === 1;
      var at = t.next_run_at ? String(t.next_run_at) : '';
      var when = paused
        ? 'Paused'
        : t.status === 'in_progress'
          ? 'Running now'
          : at
            ? 'next: <span class="local-time" data-next="1" data-at="' + sideEsc(at) + '">' + sideEsc(at.slice(0, 16).replace('T', ' ')) + ' UTC</span>'
            : 'next: soon';
      return '<li class="routine-row' + (paused ? ' is-paused' : '') + '" id="routine-' + id + '"><div class="routine-main"><a class="routine-title" href="/dashboard/' + cId + '/tasks#' + id + '">' + sideEsc(t.title) + '</a>'
        + '<div class="routine-when">' + sideEsc(SIDE_EVERY[t.recurrence] || t.recurrence) + ' &middot; ' + when + '</div><div class="card-error" id="routine-error-' + id + '" style="display:none"></div></div>'
        + '<button type="button" class="switch" role="switch" aria-checked="' + (paused ? 'false' : 'true') + '" aria-label="' + sideEsc(t.title) + '" title="' + (paused ? 'Off: click to turn on' : 'On: click to pause') + '" data-task="' + id + '" onclick="toggleRoutine(this)"><span class="switch-knob"></span></button></li>';
    }
    function renderRoutinesPane(tasks, cId) {
      var list = (tasks || []).filter(function(t) { return t.recurrence; });
      if (!list.length) return '<div class="pane-empty">No routines yet. Ask in the chat, for example: every Monday, send me a short update.</div>';
      return '<ul class="routine-list">' + list.map(function(t) { return sideRoutineRow(t, cId); }).join('') + '</ul><div class="pane-note">A routine that is off doesn&#39;t run and uses no credits.</div>';
    }
    var SIDE_FOLDER_SEGMENT = /^[\p{L}\p{N}._-]+$/u;
    function sideDocFolder(title) {
      var parts = title.split('/');
      if (parts.length < 2 || !SIDE_FOLDER_SEGMENT.test(parts[0])) return '';
      if (parts[0] === 'apps' && parts.length > 2 && SIDE_FOLDER_SEGMENT.test(parts[1])) return 'apps/' + parts[1] + '/';
      return parts[0] + '/';
    }
    function sideFolderRank(f) { return f === '' ? 0 : f === 'apps/site/' ? 1 : f.indexOf('apps/') === 0 ? 2 : 5; }
    function sideCmp(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
    function sideRepoHref(login, name) { return login + '&r=' + encodeURIComponent('/' + name); }
    function sideRepoLinks(list, base) {
      return list.map(function(r) {
        return '<a class="doc-repo" href="' + sideEsc(sideRepoHref(base, r.name)) + '" title="' + sideEsc('Repo ' + r.name) + '">' + (list.length > 1 ? sideEsc(r.name) : 'repo') + '</a>';
      }).join('');
    }
    // The company's repos host, through the owner sign-in (see repos-host.ts)
    function sideReposLogin() { return COMPANY_SLUG ? '/repos-login?slug=' + encodeURIComponent(COMPANY_SLUG) : ''; }
    function sideFileSize(n) {
      var b = Number(n) || 0;
      if (b < 1024) return b + ' B';
      if (b < 1024 * 1024) return Math.round(b / 1024) + ' KB';
      if (b < 1024 * 1024 * 1024) return Math.round((b / 1024 / 1024) * 10) / 10 + ' MB';
      return Math.round((b / 1024 / 1024 / 1024) * 10) / 10 + ' GB';
    }
    function sideFileHref(cId, base, path) {
      return '/api/company/' + cId + '/files/' + base + String(path).split('/').map(encodeURIComponent).join('/');
    }
    function sideFileRow(f, cId, base, del) {
      var path = String(f.path);
      return '<li class="file-row"><a class="file-link" href="' + sideEsc(sideFileHref(cId, base, path)) + '" download title="' + sideEsc(path) + '">' + sideEsc(path) + '</a><span class="file-meta">' + sideEsc(sideFileSize(f.size)) + ' &middot; ' + sideEsc(String(f.uploaded || '').slice(0, 10)) + '</span>'
        + (del ? '<button type="button" class="file-del" data-path="' + sideEsc(path) + '" title="Delete" aria-label="' + sideEsc('Delete ' + path) + '" onclick="deleteCompanyFile(this)">&times;</button>' : '') + '</li>';
    }
    function renderFilesSection(files, cId) {
      if (!files) return '';
      var company = files.company || [];
      var apps = files.apps || [];
      var list = company.length
        ? '<ul class="file-list">' + company.map(function(f) { return sideFileRow(f, cId, '', true); }).join('') + '</ul>' + (files.companyTruncated ? '<div class="pane-note">Showing the first ' + company.length + '.</div>' : '')
        : '<div class="pane-note">No files yet. PDFs, spreadsheets, zips and other files the AI makes for you, and files you upload, appear here.</div>';
      var appGroups = apps.map(function(a) {
        return '<details class="pane-group file-app" data-key="' + sideEsc('files-app-' + a.app) + '"><summary>' + sideEsc(a.app) + ': live files (' + (a.files || []).length + (a.truncated ? '+' : '') + ')</summary><ul class="file-list">'
          + (a.files || []).map(function(f) { return sideFileRow(f, cId, 'apps/' + encodeURIComponent(String(a.app)) + '/production/', false); }).join('') + '</ul></details>';
      }).join('');
      return '<div class="files-box" id="files-box"><div class="doc-folder-name files-head">Files<span class="files-usage">' + sideEsc(sideFileSize(files.usedBytes)) + ' of ' + sideEsc(sideFileSize(files.quotaBytes)) + '</span></div>' + list + appGroups
        + '<label class="file-upload">Upload a file<input type="file" class="file-input" onchange="uploadCompanyFile(this)"></label><div class="files-status" id="files-status" style="display:none"></div></div>';
    }
    function renderDocumentsPane(documents, cId, repos, reposLogin, files) {
      var docs = documents || [];
      var groups = {};
      docs.forEach(function(d) { var f = sideDocFolder(String(d.title)); (groups[f] = groups[f] || []).push(d); });
      var byFolder = {}, top = [];
      (reposLogin ? repos || [] : []).forEach(function(r) {
        var f = r.folder ? String(r.folder) + '/' : '';
        if (f && groups[f]) (byFolder[f] = byFolder[f] || []).push(r);
        else if (!f) top.push(r);
      });
      var base = reposLogin || '';
      var head = base && (repos || []).length
        ? '<div class="doc-repos"><a class="doc-repos-link" href="' + sideEsc(sideRepoHref(base, '')) + '">Repos</a>' + top.map(function(r) {
            return '<span class="doc-repo-at">' + (r.folder ? sideEsc(r.folder + '/') : 'All documents') + sideRepoLinks([r], base) + '</span>';
          }).join('') + '</div>'
        : '';
      var filesBox = renderFilesSection(files, cId);
      if (!docs.length) return head + '<div class="pane-empty">No documents yet.</div>' + filesBox + '<a class="pane-link" href="/dashboard/' + cId + '/documents">Open documents →</a>';
      var folders = Object.keys(groups).sort(function(a, b) { return sideFolderRank(a) - sideFolderRank(b) || sideCmp(a, b); });
      var html = folders.map(function(f) {
        var items = groups[f].map(function(d) {
          var title = String(d.title);
          return { d: d, name: title.slice(f.length) };
        }).sort(function(a, b) { return sideCmp(a.name.toLowerCase(), b.name.toLowerCase()) || sideCmp(a.name, b.name); })
          .map(function(x) { return '<li><a class="doc-row" href="/dashboard/' + cId + '/documents#' + sideEsc(x.d.id) + '" title="' + sideEsc(x.d.title) + '">' + sideEsc(x.name) + '</a></li>'; })
          .join('');
        var ul = '<ul class="doc-list">' + items + '</ul>';
        if (f === '') return ul;
        var links = byFolder[f] ? sideRepoLinks(byFolder[f], base) : '';
        if (groups[f].length > 12) return '<details class="pane-group doc-folder" data-key="' + sideEsc('docs-' + f) + '"><summary class="doc-folder-name">' + sideEsc(f) + ' (' + groups[f].length + ')' + links + '</summary>' + ul + '</details>';
        return '<div class="doc-folder"><div class="doc-folder-name">' + sideEsc(f) + links + '</div>' + ul + '</div>';
      }).join('');
      return head + html + filesBox + '<a class="pane-link" href="/dashboard/' + cId + '/documents">Open documents →</a>';
    }

    // Re-render the three panes, keeping folded groups as the founder left them
    function paintSidePanel(data) {
      var side = document.getElementById('side-panel');
      if (!side) return;
      var open = {};
      side.querySelectorAll('details[data-key]').forEach(function(d) { if (d.open) open[d.getAttribute('data-key')] = true; });
      var panes = { tasks: renderTasksPane(data.tasks, COMPANY_ID), routines: renderRoutinesPane(data.tasks, COMPANY_ID), documents: renderDocumentsPane(data.documents, COMPANY_ID, data.repos, sideReposLogin(), data.files) };
      Object.keys(panes).forEach(function(k) { var p = document.getElementById('tab-' + k); if (p) p.innerHTML = panes[k]; });
      side.querySelectorAll('details[data-key]').forEach(function(d) { if (open[d.getAttribute('data-key')]) d.open = true; });
      paintLocalTimes(side);
    }

    // "next: Mon 30 Nov 09:00" in the founder's own time zone
    var SIDE_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    var SIDE_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    // next = a future run time: a time already past shows as "soon";
    // short (data-short): "21:42" today, "28 Nov" this year, else "28 Nov 2025"
    function localTimeText(iso, next, short) {
      var d = new Date(iso);
      if (isNaN(d.getTime())) return '';
      if (next && d.getTime() <= Date.now()) return 'soon';
      var p = function(n) { return (n < 10 ? '0' : '') + n; };
      if (short) {
        var now = new Date(Date.now());
        if (d.toDateString() === now.toDateString()) return p(d.getHours()) + ':' + p(d.getMinutes());
        return d.getDate() + ' ' + SIDE_MONTHS[d.getMonth()] + (d.getFullYear() === now.getFullYear() ? '' : ' ' + d.getFullYear());
      }
      return SIDE_DAYS[d.getDay()] + ' ' + d.getDate() + ' ' + SIDE_MONTHS[d.getMonth()] + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    }
    function paintLocalTimes(root) {
      (root || document).querySelectorAll('.local-time[data-at]').forEach(function(el) {
        var text = localTimeText(el.getAttribute('data-at'), el.hasAttribute('data-next'), el.hasAttribute('data-short'));
        if (text) el.textContent = text;
      });
    }

    function routineError(id, text) {
      var e = document.getElementById('routine-error-' + id);
      if (!e) return;
      e.textContent = text || '';
      e.style.display = text ? '' : 'none';
    }
    // The on/off switch of a routine: flips at once, back on an error
    function toggleRoutine(btn) {
      var id = btn.getAttribute('data-task');
      if (!id || !COMPANY_ID || btn.disabled) return;
      var wasOn = btn.getAttribute('aria-checked') === 'true';
      btn.setAttribute('aria-checked', wasOn ? 'false' : 'true');
      btn.disabled = true;
      routineError(id, '');
      var undo = function(msg) { btn.setAttribute('aria-checked', wasOn ? 'true' : 'false'); btn.disabled = false; routineError(id, msg); };
      fetch('/api/company/' + COMPANY_ID + '/tasks/' + encodeURIComponent(id) + '/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ paused: wasOn })
      }).then(function(r) { return r.json().catch(function() { return {}; }).then(function(j) { return { ok: r.ok, j: j }; }); })
        .then(function(res) {
          if (!res.ok) { undo((res.j && res.j.error) || 'Something went wrong, please try again.'); return; }
          btn.disabled = false;
          refreshDashboard();
        })
        .catch(function() { undo('Network error, please try again.'); });
    }

    // Files: upload into uploads/ (streamed to R2 by the owner route), delete
    var FILES_MAX_BYTES = ${MAX_FILE_BYTES};
    function filesStatus(text, isError) {
      var e = document.getElementById('files-status');
      if (!e) return;
      e.textContent = text || '';
      e.className = 'files-status' + (isError ? ' is-error' : '');
      e.style.display = text ? '' : 'none';
    }
    // The name as a file path part: letters, digits, spaces and . _ - ( ) + , = @ ~
    function sideFileName(name) {
      // Whole characters (no half of an emoji), the last 120; no leading dot or space
      var n = Array.from(String(name || '').normalize('NFC').replace(/[^\p{L}\p{M}\p{N}._()+,=@~ -]+/gu, '_')).slice(-120).join('');
      n = n.replace(/^[\s.]+|\s+$/g, '');
      return n || 'file';
    }
    function filesSend(method, path, body, type, query) {
      var headers = {};
      if (type) headers['Content-Type'] = type;
      return fetch('/api/company/' + COMPANY_ID + '/files/' + String(path).split('/').map(encodeURIComponent).join('/') + (query || ''), { method: method, credentials: 'include', headers: headers, body: body })
        .then(function(r) { return r.json().catch(function() { return {}; }).then(function(j) { return { ok: r.ok, j: j }; }); });
    }
    function uploadCompanyFile(input) {
      var f = input && input.files && input.files[0];
      if (!f || !COMPANY_ID) return;
      input.value = '';
      if (f.size > FILES_MAX_BYTES) { filesStatus('This file is larger than ' + sideFileSize(FILES_MAX_BYTES) + '.', true); return; }
      var path = 'uploads/' + sideFileName(f.name);
      filesStatus('Uploading ' + path + '…');
      // An existing file is never replaced: the server picks "name (2).ext"
      filesSend('PUT', path, f, f.type || 'application/octet-stream', '?rename=1')
        .then(function(res) {
          if (!res.ok) { filesStatus((res.j && res.j.error) || 'The upload failed, please try again.', true); return; }
          filesStatus('');
          refreshDashboard();
        })
        .catch(function() { filesStatus('Network error, please try again.', true); });
    }
    function deleteCompanyFile(btn) {
      var path = btn.getAttribute('data-path');
      if (!path || !COMPANY_ID || btn.disabled) return;
      if (!confirm('Delete ' + path + '? This can\'t be undone.')) return;
      btn.disabled = true;
      filesSend('DELETE', path)
        .then(function(res) {
          if (!res.ok) { btn.disabled = false; filesStatus((res.j && res.j.error) || 'Something went wrong, please try again.', true); return; }
          refreshDashboard();
        })
        .catch(function() { btn.disabled = false; filesStatus('Network error, please try again.', true); });
    }
    paintLocalTimes(document.getElementById('side-panel'));
`;
