// The "Code" section of the dashboard: the company's Git repos (see
// repos.ts) with their last commit, and buttons for read-only clone links.
// reposHTML renders it on the server; REPOS_SCRIPT holds the same renderer
// for the browser (refreshDashboard) plus the button handlers. Keep the two
// renderers in sync. Shown only when the company has a repo.
import { escapeHtml } from "../types";

/** Days a clone link works: for the founder, and for a customer. */
export const FOUNDER_LINK_DAYS = 7;
export const CUSTOMER_LINK_DAYS = 30;

function when(iso: string | null) {
  return iso ? String(iso).slice(0, 16).replace("T", " ") : "";
}

function repoHTML(r: any): string {
  const name = escapeHtml(String(r.name));
  const folder = escapeHtml(String(r.folder || "all files"));
  const last = r.last_commit
    ? `<div class="item-meta"><code>${escapeHtml(String(r.last_commit).slice(0, 7))}</code> ${escapeHtml(String(r.last_message || ""))} &middot; ${escapeHtml(when(r.last_commit_at))}</div>`
    : `<div class="item-meta">No commits yet</div>`;
  const buttons = r.last_commit
    ? `<div class="card-actions"><button type="button" class="card-btn" data-repo="${name}" data-for="founder" onclick="repoLink(this)">Clone</button><button type="button" class="card-btn" data-repo="${name}" data-for="customer" onclick="repoLink(this)">Create clone link for a customer</button></div>`
    : "";
  return `<div class="section-item" id="repo-${name}"><strong>${name}</strong> <span class="item-meta">${folder}</span>${last}${buttons}<div id="repo-link-${name}"></div></div>`;
}

export function reposHTML(repos: any[] | undefined): string {
  if (!repos || !repos.length) return "";
  return `<div class="section" id="repos"><h3>Code</h3>${repos.map(repoHTML).join("")}</div>`;
}

export const REPOS_CSS = `
    .repo-link { width: 100%; margin-top: 8px; padding: 6px 8px; border: 1px solid #ccc; border-radius: 4px; font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; background: #f7f7f7; color: #111; }
    @media (prefers-color-scheme: dark) {
      .repo-link { background: #1e1e1e; color: #e0e0e0; border-color: #444; }
    }`;

// Browser code (ES5, no template literals). Uses COMPANY_ID, cardEsc() and
// the card-btn styles from the "Needs you" script.
export const REPOS_SCRIPT = String.raw`
    // Clone links made in this page view, by repo (kept across re-renders)
    var REPO_LINKS = {};
    function repoWhen(iso) { return iso ? String(iso).slice(0, 16).replace('T', ' ') : ''; }
    function renderRepoLink(name) {
      var l = REPO_LINKS[name];
      if (!l) return '';
      if (l.error) return '<div class="card-error">' + cardEsc(l.error) + '</div>';
      if (l.busy) return '<div class="item-meta">Creating link…</div>';
      return '<input class="repo-link" readonly value="' + cardEsc(l.text) + '" onclick="this.select()">'
        + '<div class="card-actions"><button type="button" class="card-btn" data-repo="' + cardEsc(name) + '" onclick="repoCopy(this)">Copy</button></div>'
        + '<div class="item-meta">' + cardEsc(l.note) + '</div>';
    }
    function renderRepo(r) {
      var name = cardEsc(r.name);
      var last = r.last_commit
        ? '<div class="item-meta"><code>' + cardEsc(String(r.last_commit).slice(0, 7)) + '</code> ' + cardEsc(r.last_message || '') + ' &middot; ' + cardEsc(repoWhen(r.last_commit_at)) + '</div>'
        : '<div class="item-meta">No commits yet</div>';
      var buttons = r.last_commit
        ? '<div class="card-actions"><button type="button" class="card-btn" data-repo="' + name + '" data-for="founder" onclick="repoLink(this)">Clone</button>'
          + '<button type="button" class="card-btn" data-repo="' + name + '" data-for="customer" onclick="repoLink(this)">Create clone link for a customer</button></div>'
        : '';
      return '<div class="section-item" id="repo-' + name + '"><strong>' + name + '</strong> <span class="item-meta">' + cardEsc(r.folder || 'all files') + '</span>'
        + last + buttons + '<div id="repo-link-' + name + '">' + renderRepoLink(r.name) + '</div></div>';
    }
    function renderRepos(repos) {
      if (!repos || !repos.length) return '';
      return '<div class="section" id="repos"><h3>Code</h3>' + repos.map(renderRepo).join('') + '</div>';
    }
    function paintRepoLink(name) {
      var box = document.getElementById('repo-link-' + name);
      if (box) box.innerHTML = renderRepoLink(name);
    }
    function repoLink(btn) {
      var name = btn.getAttribute('data-repo');
      var forCustomer = btn.getAttribute('data-for') === 'customer';
      var days = forCustomer ? ${CUSTOMER_LINK_DAYS} : ${FOUNDER_LINK_DAYS};
      if (!name || !COMPANY_ID) return;
      REPO_LINKS[name] = { busy: true };
      paintRepoLink(name);
      fetch('/api/company/' + COMPANY_ID + '/repos/' + encodeURIComponent(name) + '/clone-link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ expiresInDays: days })
      }).then(function(r) { return r.json(); })
        .then(function(j) {
          if (!j || j.error || !j.cloneUrl) { REPO_LINKS[name] = { error: (j && j.error) || 'Something went wrong, please try again.' }; }
          else {
            var until = String(j.expiresAt || '').slice(0, 10);
            REPO_LINKS[name] = forCustomer
              ? { text: j.cloneUrl, note: 'Send this link to your customer. They can download the code with: git clone <link>. It only allows reading and works until ' + until + '. Anyone with the link can read the code, so share it only with them.' }
              : { text: j.command, note: 'Run this in a terminal to download the code. Read-only, works until ' + until + '.' };
          }
          paintRepoLink(name);
        })
        .catch(function() { REPO_LINKS[name] = { error: 'Network error, please try again.' }; paintRepoLink(name); });
    }
    function repoCopy(btn) {
      var l = REPO_LINKS[btn.getAttribute('data-repo')];
      if (!l || !l.text || !navigator.clipboard) return;
      navigator.clipboard.writeText(l.text).then(function() { btn.textContent = 'Copied'; setTimeout(function() { btn.textContent = 'Copy'; }, 1500); });
    }
`;
