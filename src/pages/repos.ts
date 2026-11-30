// Git repos on the dashboard (see repos.ts). The repos themselves live on
// the company's repos host, <slug>-repos.openpolsia.com (repos-host.ts):
// the Documents list links there (side-panel.ts). What stays here is the
// inside of the repo cards in "Needs you" (restore, clone link for a
// customer), and the box that shows a customer's clone link once, right
// after the founder approved its card. repoCardInner renders on the server;
// REPOS_SCRIPT holds the same renderer for the browser plus the handlers.
// Keep the two in sync.

/** Days a clone link from the repo page works: founder, customer. */
export const FOUNDER_LINK_DAYS = 7;
export const CUSTOMER_LINK_DAYS = 30;

const REPO_CARD_KINDS = ["restore", "clone_link"];
export const isRepoCardKind = (kind: string) => REPO_CARD_KINDS.includes(kind);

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

// Browser code (ES5, no template literals). Uses cardEsc() and cardBtn()
// from the "Needs you" script and sideReposLogin(), sideRepoHref() from the left panel's.
export const REPOS_SCRIPT = String.raw`
    function isRepoCardKind(kind) { return kind === 'restore' || kind === 'clone_link'; }
    function customerLinkNote(until) {
      return 'Send this link to your customer. They can download the code with: git clone <link>. It only allows reading and works until ' + until + '. Anyone with the link can read the code, so share it only with them.';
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
    // An approved clone-link card: show the link once, above "Needs you"
    // (#repo-link-box is never re-rendered by refreshDashboard)
    function repoShowLink(link) {
      var box = document.getElementById('repo-link-box');
      if (!box || !link || !link.repo || !link.cloneUrl) return;
      var until = String(link.expiresAt || '').slice(0, 10);
      var page = sideReposLogin() ? sideRepoHref(sideReposLogin(), link.repo) : '';
      box.innerHTML = '<div class="section"><h3>Clone link for ' + cardEsc(link.customer || 'your customer') + '</h3><div class="section-item">'
        + '<div class="item-meta">Repo ' + cardEsc(link.repo) + '</div>'
        + '<input class="repo-link" id="repo-link-text" readonly value="' + cardEsc(link.cloneUrl) + '" onclick="this.select()">'
        + '<div class="card-actions"><button type="button" class="card-btn" onclick="repoCopyLink(this)">Copy</button><button type="button" class="card-btn" onclick="repoHideLink()">Done</button></div>'
        + '<div class="item-meta">' + cardEsc(customerLinkNote(until)) + ' This link is shown only now.'
        + (page ? ' To end it early: "Revoke all links" on the <a href="' + cardEsc(page) + '" target="_blank" rel="noopener">repo page</a>.' : '') + '</div></div></div>';
      box.hidden = false;
      if (box.scrollIntoView) box.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    function repoCopyLink(btn) {
      var input = document.getElementById('repo-link-text');
      if (!input || !navigator.clipboard) return;
      navigator.clipboard.writeText(input.value).then(function() { btn.textContent = 'Copied'; setTimeout(function() { btn.textContent = 'Copy'; }, 1500); });
    }
    function repoHideLink() {
      var box = document.getElementById('repo-link-box');
      if (box) { box.innerHTML = ''; box.hidden = true; }
    }
`;
