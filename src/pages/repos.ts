// The "Code" section of the dashboard: the company's Git repos (see
// repos.ts) with their last commit, buttons for read-only clone links and to
// revoke them, and the inside of the repo cards in "Needs you" (restore,
// clone link for a customer). reposHTML / repoCardInner render on the
// server; REPOS_SCRIPT holds the same renderers for the browser
// (refreshDashboard) plus the button handlers. Keep the two in sync. The
// Code section shows only when the company has a repo.
import { escapeHtml } from "../types";

/** Days a clone link from the Code section works: founder, customer. */
export const FOUNDER_LINK_DAYS = 7;
export const CUSTOMER_LINK_DAYS = 30;

const REPO_CARD_KINDS = ["restore", "clone_link"];
export const isRepoCardKind = (kind: string) => REPO_CARD_KINDS.includes(kind);

function when(iso: string | null) {
  return iso ? String(iso).slice(0, 16).replace("T", " ") : "";
}

function repoHTML(r: any): string {
  const name = escapeHtml(String(r.name));
  const folder = escapeHtml(String(r.folder || "all files"));
  const last = r.last_commit
    ? `<div class="item-meta"><code>${escapeHtml(String(r.last_commit).slice(0, 7))}</code> ${escapeHtml(String(r.last_message || ""))} &middot; ${escapeHtml(when(r.last_commit_at))}</div>`
    : `<div class="item-meta">No commits yet</div>`;
  const b = (f: string, label: string) => `<button type="button" class="card-btn" data-repo="${name}" data-for="${f}" onclick="repoLink(this)">${label}</button>`;
  const buttons = r.last_commit
    ? `<div class="card-actions">${b("founder", "Clone")}${b("customer", "Create clone link for a customer")}<button type="button" class="card-btn" data-repo="${name}" onclick="repoRevoke(this)">Revoke all links</button></div>`
    : "";
  return `<div class="section-item" id="repo-${name}"><strong>${name}</strong> <span class="item-meta">${folder}</span>${last}${buttons}<div id="repo-link-${name}"></div></div>`;
}

export function reposHTML(repos: any[] | undefined): string {
  if (!repos || !repos.length) return "";
  return `<div class="section" id="repos"><h3>Code</h3>${repos.map(repoHTML).join("")}</div>`;
}

/** The inside of a restore or clone-link card: what it does, and Approve or
 *  Reject (no editing, no answer box). `btn` is the "Needs you" button maker. */
export function repoCardInner(c: any, btn: (id: string, action: string, label: string, primary?: boolean) => string): string {
  if (c.status === "sending") return `<div class="item-meta card-sending">${c.kind === "restore" ? "Restoring…" : "Creating link…"}</div>`;
  const approve = c.kind === "restore" ? "Restore" : "Create link";
  return `<div class="card-actions">${btn(c.id, "approve", approve, true)}${btn(c.id, "reject", "Reject")}</div>`;
}

export const REPOS_CSS = `
    .repo-link { width: 100%; margin-top: 8px; padding: 6px 8px; border: 1px solid #ccc; border-radius: 4px; font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; background: #f7f7f7; color: #111; }
    @media (prefers-color-scheme: dark) {
      .repo-link { background: #1e1e1e; color: #e0e0e0; border-color: #444; }
    }`;

// Browser code (ES5, no template literals). Uses COMPANY_ID, and cardEsc()
// and cardBtn() from the "Needs you" script.
export const REPOS_SCRIPT = String.raw`
    // Clone links made in this page view, by repo (kept across re-renders;
    // never stored anywhere else)
    var REPO_LINKS = {};
    function isRepoCardKind(kind) { return kind === 'restore' || kind === 'clone_link'; }
    function repoWhen(iso) { return iso ? String(iso).slice(0, 16).replace('T', ' ') : ''; }
    function renderRepoLink(name) {
      var l = REPO_LINKS[name];
      if (!l) return '';
      if (l.error) return '<div class="card-error">' + cardEsc(l.error) + '</div>';
      if (l.busy) return '<div class="item-meta">' + cardEsc(l.busy) + '</div>';
      if (l.info) return '<div class="item-meta">' + cardEsc(l.info) + '</div>';
      return '<input class="repo-link" readonly value="' + cardEsc(l.text) + '" onclick="this.select()">'
        + '<div class="card-actions"><button type="button" class="card-btn" data-repo="' + cardEsc(name) + '" onclick="repoCopy(this)">Copy</button></div>'
        + '<div class="item-meta">' + cardEsc(l.note) + '</div>';
    }
    function renderRepo(r) {
      var name = cardEsc(r.name);
      var last = r.last_commit
        ? '<div class="item-meta"><code>' + cardEsc(String(r.last_commit).slice(0, 7)) + '</code> ' + cardEsc(r.last_message || '') + ' &middot; ' + cardEsc(repoWhen(r.last_commit_at)) + '</div>'
        : '<div class="item-meta">No commits yet</div>';
      var b = function(f, label) { return '<button type="button" class="card-btn" data-repo="' + name + '" data-for="' + f + '" onclick="repoLink(this)">' + label + '</button>'; };
      var buttons = r.last_commit
        ? '<div class="card-actions">' + b('founder', 'Clone') + b('customer', 'Create clone link for a customer')
          + '<button type="button" class="card-btn" data-repo="' + name + '" onclick="repoRevoke(this)">Revoke all links</button></div>'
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
    function repoPost(name, path, body) {
      return fetch('/api/company/' + COMPANY_ID + '/repos/' + encodeURIComponent(name) + '/' + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(body || {})
      }).then(function(r) { return r.json(); });
    }
    function customerLinkNote(until) {
      return 'Send this link to your customer. They can download the code with: git clone <link>. It only allows reading and works until ' + until + '. Anyone with the link can read the code, so share it only with them.';
    }
    function repoLink(btn) {
      var name = btn.getAttribute('data-repo');
      var forCustomer = btn.getAttribute('data-for') === 'customer';
      if (!name || !COMPANY_ID) return;
      REPO_LINKS[name] = { busy: 'Creating link…' };
      paintRepoLink(name);
      repoPost(name, 'clone-link', { expiresInDays: forCustomer ? ${CUSTOMER_LINK_DAYS} : ${FOUNDER_LINK_DAYS} })
        .then(function(j) {
          if (!j || j.error || !j.cloneUrl) { REPO_LINKS[name] = { error: (j && j.error) || 'Something went wrong, please try again.' }; }
          else {
            var until = String(j.expiresAt || '').slice(0, 10);
            REPO_LINKS[name] = forCustomer
              ? { text: j.cloneUrl, note: customerLinkNote(until) }
              : { text: j.command, note: 'Run this in a terminal to download the code. Read-only, works until ' + until + '.' };
          }
          paintRepoLink(name);
        })
        .catch(function() { REPO_LINKS[name] = { error: 'Network error, please try again.' }; paintRepoLink(name); });
    }
    function repoRevoke(btn) {
      var name = btn.getAttribute('data-repo');
      if (!name || !COMPANY_ID) return;
      if (!confirm('Revoke all clone links for ' + name + '? Everyone who has one (you and customers) loses access.')) return;
      REPO_LINKS[name] = { busy: 'Revoking…' };
      paintRepoLink(name);
      repoPost(name, 'revoke-links')
        .then(function(j) {
          REPO_LINKS[name] = !j || j.error
            ? { error: (j && j.error) || 'Something went wrong, please try again.' }
            : { info: j.revoked ? 'Revoked ' + j.revoked + ' link' + (j.revoked === 1 ? '' : 's') + '.' : 'There were no active links.' };
          paintRepoLink(name);
        })
        .catch(function() { REPO_LINKS[name] = { error: 'Network error, please try again.' }; paintRepoLink(name); });
    }
    function repoCopy(btn) {
      var l = REPO_LINKS[btn.getAttribute('data-repo')];
      if (!l || !l.text || !navigator.clipboard) return;
      navigator.clipboard.writeText(l.text).then(function() { btn.textContent = 'Copied'; setTimeout(function() { btn.textContent = 'Copy'; }, 1500); });
    }

    // Repo cards in "Needs you" (see cardAction)
    function renderRepoCardInner(c) {
      if (c.status === 'sending') return '<div class="item-meta card-sending">' + (c.kind === 'restore' ? 'Restoring…' : 'Creating link…') + '</div>';
      return '<div class="card-actions">' + cardBtn(c.id, 'approve', c.kind === 'restore' ? 'Restore' : 'Create link', true) + cardBtn(c.id, 'reject', 'Reject') + '</div>';
    }
    function repoCardConfirmText(kind) {
      return kind === 'restore'
        ? 'Restore these files now? Files changed since then go back, files added since are removed. The current version is saved first.'
        : 'Create a read-only clone link for this customer? You send it to them yourself.';
    }
    function repoCardBusy(btn, kind) {
      btn.setAttribute('data-label', btn.textContent);
      btn.textContent = kind === 'restore' ? 'Restoring…' : 'Creating link…';
    }
    function repoCardIdle(btn) {
      var l = btn.getAttribute('data-label');
      if (l) { btn.textContent = l; btn.removeAttribute('data-label'); }
    }
    // An approved clone-link card: show the link under its repo in Code
    function repoShowLink(link) {
      if (!link || !link.repo || !link.cloneUrl) return;
      var until = String(link.expiresAt || '').slice(0, 10);
      REPO_LINKS[link.repo] = { text: link.cloneUrl, note: 'For ' + (link.customer || 'your customer') + '. ' + customerLinkNote(until) + ' This link is shown only now.' };
      paintRepoLink(link.repo);
      var el = document.getElementById('repo-' + link.repo);
      if (el && el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
`;
