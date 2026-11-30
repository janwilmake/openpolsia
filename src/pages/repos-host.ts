// Pages of the repos host, <slug>-repos.openpolsia.com (see repos-host.ts):
// the list of repos and one page per repo. Server-rendered, small, no
// external assets, light and dark like the dashboard. Repo names, folders,
// file paths, commit messages and the company name are untrusted: all of it
// goes through esc(), and the page script only reads data-* attributes and
// writes with textContent / value (never innerHTML). The pages are served
// with a CSP that allows only the script carrying this response's nonce.
import { escapeHtml } from "../types";
import type { HostRepo, HostRepoPage } from "../repos";
import { FOUNDER_LINK_DAYS, CUSTOMER_LINK_DAYS } from "./repos";

const esc = (v: unknown) => escapeHtml(String(v == null ? "" : v));

export interface ReposPageCtx {
  companyName: string;
  slug: string;
  /** This host's origin, e.g. https://acme-repos.openpolsia.com */
  base: string;
  owner: boolean;
  /** CSP nonce of this response */
  nonce: string;
  path: string;
}

const when = (iso: string | null | undefined) => (iso ? esc(String(iso).slice(0, 16).replace("T", " ")) + " UTC" : "");
const folderText = (f: string) => (f ? esc(f) + "/" : "all documents");

const CSS = `
  :root { --bg: #fff; --fg: #111; --muted: #777; --line: #ddd; --line-soft: #eee; --hover: #f3f3f3; --code: #f7f7f7; --switch-off: #d1d1d6; }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #121212; --fg: #e0e0e0; --muted: #8a8a8a; --line: #333; --line-soft: #262626; --hover: #1f1f1f; --code: #1e1e1e; --switch-off: #48484a; }
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  [hidden] { display: none !important; }
  body { background: var(--bg); color: var(--fg); font: 14px/1.5 -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; }
  a { color: inherit; }
  .wrap { max-width: 760px; margin: 0 auto; padding: 0 16px 48px; }
  header { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 16px 0; border-bottom: 1px solid var(--line); margin-bottom: 24px; }
  .brand { font: 700 18px Georgia, 'Times New Roman', serif; text-decoration: none; overflow-wrap: anywhere; }
  .who { font-size: 12px; color: var(--muted); display: flex; align-items: center; gap: 8px; flex: none; }
  h1 { font: 700 24px Georgia, 'Times New Roman', serif; margin-bottom: 6px; overflow-wrap: anywhere; }
  h2 { font-size: 13px; font-weight: 600; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; margin: 28px 0 8px; }
  .meta { color: var(--muted); font-size: 13px; overflow-wrap: anywhere; }
  .note { color: var(--muted); font-size: 12px; margin-top: 6px; }
  .crumb { font-size: 13px; color: var(--muted); margin-bottom: 8px; }
  .badge { display: inline-block; font-size: 11px; font-weight: 600; padding: 1px 8px; border-radius: 10px; border: 1px solid var(--line); color: var(--muted); vertical-align: middle; margin-left: 6px; }
  .badge-public { color: #1e7e34; border-color: #1e7e34; }
  ul.repos { list-style: none; }
  ul.repos li { border-bottom: 1px solid var(--line-soft); }
  ul.repos a.row { display: block; padding: 12px 8px; margin: 0 -8px; border-radius: 6px; text-decoration: none; }
  ul.repos a.row:hover { background: var(--hover); }
  .name { font-weight: 600; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; overflow-wrap: anywhere; }
  code, .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  ul.files, ul.commits { list-style: none; border: 1px solid var(--line); border-radius: 6px; }
  ul.files li, ul.commits li { padding: 6px 10px; border-bottom: 1px solid var(--line-soft); overflow-wrap: anywhere; }
  ul.files li:last-child, ul.commits li:last-child { border-bottom: none; }
  ul.commits code { color: var(--muted); margin-right: 8px; }
  .clone { display: flex; gap: 8px; }
  .clone input, input.out { flex: 1; min-width: 0; width: 100%; padding: 7px 9px; border: 1px solid var(--line); border-radius: 4px; background: var(--code); color: var(--fg); font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; }
  .btn { background: var(--bg); color: var(--fg); border: 1px solid var(--line); border-radius: 4px; padding: 6px 12px; font: 600 12px -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; cursor: pointer; }
  .btn:hover { background: var(--hover); }
  .btn:disabled { opacity: .6; cursor: default; }
  .link-btn { background: none; border: none; color: var(--muted); font: inherit; text-decoration: underline; cursor: pointer; padding: 0; }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
  .out-box { margin-top: 10px; }
  .error { color: #c0392b; font-size: 13px; margin-top: 8px; }
  .setting { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 10px 0; border-bottom: 1px solid var(--line-soft); }
  .switch { flex: none; position: relative; width: 40px; height: 24px; border-radius: 12px; border: none; background: var(--switch-off); cursor: pointer; padding: 0; }
  .switch[aria-checked="true"] { background: #34c759; }
  .switch:disabled { opacity: .6; cursor: default; }
  .switch-knob { position: absolute; top: 2px; left: 2px; width: 20px; height: 20px; border-radius: 50%; background: #fff; box-shadow: 0 1px 3px rgba(0,0,0,.3); }
  .switch[aria-checked="true"] .switch-knob { transform: translateX(16px); }
  .btn:focus-visible, .switch:focus-visible, a:focus-visible { outline: 2px solid #2980b9; outline-offset: 2px; }
  .empty { color: var(--muted); padding: 12px 0; }
  footer { margin-top: 40px; font-size: 12px; color: var(--muted); }
`;

// Browser code (ES5): the Copy buttons
const SCRIPT = String.raw`
(function() {
  function $(id) { return document.getElementById(id); }
  function copyFrom(btn) {
    var input = $(btn.getAttribute('data-copy'));
    if (!input || !navigator.clipboard) return;
    navigator.clipboard.writeText(input.value).then(function() { btn.textContent = 'Copied'; setTimeout(function() { btn.textContent = 'Copy'; }, 1500); });
  }
  document.querySelectorAll('[data-copy]').forEach(function(b) { b.addEventListener('click', function() { copyFrom(b); }); });
})();
`;

// Only on the owner's repo pages: the buttons call this host's own /_/api
// (the server checks the owner cookie and the origin)
const OWNER_SCRIPT = String.raw`
(function() {
  function $(id) { return document.getElementById(id); }
  var repo = document.body.getAttribute('data-repo');
  if (!repo) return;
  function post(action, body) {
    return fetch('/_/api/' + encodeURIComponent(repo) + '/' + action, {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {})
    }).then(function(r) { return r.json().catch(function() { return {}; }).then(function(j) { return { ok: r.ok, j: j }; }); });
  }
  function show(text, note, isError) {
    var box = $('link-out');
    if (!box) return;
    box.hidden = false;
    $('link-text').value = text || '';
    $('link-text').parentNode.hidden = !text;
    $('link-note').textContent = note || '';
    $('link-note').className = isError ? 'error' : 'note';
  }
  function busy(btn, on, label) {
    if (on) { btn.setAttribute('data-label', btn.textContent); btn.textContent = label; btn.disabled = true; }
    else { btn.textContent = btn.getAttribute('data-label') || btn.textContent; btn.disabled = false; }
  }
  var fail = function(j) { return (j && j.error) || 'Something went wrong, please try again.'; };
  document.querySelectorAll('[data-act]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      var act = btn.getAttribute('data-act');
      if (act === 'public') {
        var makePublic = btn.getAttribute('aria-checked') !== 'true';
        var allDocs = document.body.getAttribute('data-all-docs') === '1';
        var warning = 'Make ' + repo + ' public?\n\nAnyone can then see its page and clone it without a link: the whole Git history, including files that were deleted or changed since, not only the current files. Every later commit is public as soon as it is made. Switching it back to private stops new clones, but copies already made stay out there.';
        var body = { public: makePublic };
        if (makePublic && allDocs) {
          // The repo of ALL documents: notes, plans, customer emails saved as
          // documents... everything. Type the name to go on (checked by the server too)
          var typed = prompt(warning + '\n\nThis repo holds ALL of the company\'s documents (not one folder): everything you or the AI saved, now and later. Type ' + repo + ' to make it public.');
          if (typed === null) return;
          body.confirmName = typed.trim();
        } else if (!confirm(makePublic ? warning : 'Make ' + repo + ' private? Its public address stops working at once.')) return;
        btn.disabled = true;
        post('public', body).then(function(res) {
          if (!res.ok) { btn.disabled = false; show('', fail(res.j), true); return; }
          location.reload();
        }).catch(function() { btn.disabled = false; show('', 'Network error, please try again.', true); });
        return;
      }
      if (act === 'revoke-links' && !confirm('Revoke all clone links for ' + repo + '? Everyone who has one (you and customers) loses access.')) return;
      busy(btn, true, act === 'revoke-links' ? 'Revoking…' : 'Creating link…');
      post(act).then(function(res) {
        busy(btn, false);
        var j = res.j || {};
        if (!res.ok || j.error) { show('', fail(j), true); return; }
        var until = String(j.expiresAt || '').slice(0, 10);
        if (act === 'revoke-links') show('', j.revoked ? 'Revoked ' + j.revoked + ' link' + (j.revoked === 1 ? '' : 's') + '.' : 'There were no active links.');
        else if (act === 'clone-link') show(j.command, 'Run this in a terminal to download the code. Read-only, works until ' + until + '.');
        else show(j.cloneUrl, 'Send this link to your customer. They download the code with: git clone <link>. It only allows reading and works until ' + until + '. Anyone with the link can read the code, so share it only with them; "Revoke all links" ends it.');
      }).catch(function() { busy(btn, false); show('', 'Network error, please try again.', true); });
    });
  });
})();
`;

function shell(ctx: Pick<ReposPageCtx, "companyName" | "owner" | "nonce" | "path"> | null, title: string, body: string, attrs = ""): string {
  const who = !ctx
    ? ""
    : ctx.owner
      ? `<span>Signed in as the owner</span><form method="post" action="/_/logout"><button type="submit" class="link-btn">Sign out</button></form>`
      : `<a href="/_/login?r=${esc(encodeURIComponent(ctx.path))}">Owner sign in</a>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"><style>${CSS}</style></head>
<body${attrs}><div class="wrap">
<header><a class="brand" href="/">${ctx ? esc(ctx.companyName) + " &middot; " : ""}Repos</a><span class="who">${who}</span></header>
${body}
<footer>Hosted on <a href="https://openpolsia.com">OpenPolsia</a>.</footer>
</div>${ctx ? `<script nonce="${esc(ctx.nonce)}">${SCRIPT}${ctx.owner && attrs ? OWNER_SCRIPT : ""}</script>` : ""}</body></html>`;
}

function badge(isPublic: boolean): string {
  return isPublic ? `<span class="badge badge-public">Public</span>` : `<span class="badge">Private</span>`;
}

function lastCommitText(r: HostRepo): string {
  return r.last_commit
    ? `${esc(r.last_message || "")} &middot; ${when(r.last_commit_at)} &middot; <code>${esc(String(r.last_commit).slice(0, 7))}</code>`
    : "No commits yet";
}

export function reposListPageHTML(ctx: ReposPageCtx, repos: HostRepo[]): string {
  const list = repos.length
    ? `<ul class="repos">${repos
        .map(
          (r) =>
            `<li><a class="row" href="/${esc(encodeURIComponent(r.name))}"><span class="name">${esc(r.name)}</span>${badge(!!r.public)}<div class="meta">${folderText(r.folder)} &middot; ${r.files} file${r.files === 1 ? "" : "s"}</div><div class="meta">${lastCommitText(r)}</div></a></li>`
        )
        .join("")}</ul>`
    : `<p class="empty">${ctx.owner ? "No repos yet. Ask the AI on your dashboard to create one for a folder of your documents." : "No public repositories."}</p>`;
  const intro = ctx.owner
    ? `<p class="meta">You see all repos because you are signed in as the owner. Visitors only see the public ones; private repos don&#39;t exist for them.</p>`
    : `<p class="meta">Code of ${esc(ctx.companyName)}, read-only.</p>`;
  return shell(ctx, `${ctx.companyName} repos`, `<h1>Repositories</h1>${intro}${list}`);
}

export function repoPageHTML(ctx: ReposPageCtx, page: HostRepoPage): string {
  const r = page.repo;
  const name = esc(r.name);
  const cloneUrl = `${ctx.base}/${r.name}`;
  let clone: string;
  if (!r.last_commit) clone = `<p class="empty">Nothing to clone yet: this repo has no commits.</p>`;
  else if (r.public) {
    clone = `<div class="clone"><input id="clone-cmd" readonly value="${esc("git clone " + cloneUrl)}" aria-label="Clone command"><button type="button" class="btn" data-copy="clone-cmd">Copy</button></div><p class="note">Read-only. Anyone can clone this repo with this address; it doesn&#39;t expire.</p>`;
  } else {
    clone = `<p class="meta">Private: only you can see this page.</p><div class="actions"><button type="button" class="btn" data-act="clone-link">Clone</button><button type="button" class="btn" data-act="share-link">Share a read-only link</button></div><p class="note">Clone makes a read-only command for you (${FOUNDER_LINK_DAYS} days). Share makes a read-only link for a customer (${CUSTOMER_LINK_DAYS} days). Both are shown only once.</p>`;
  }
  const out = ctx.owner
    ? `<div class="out-box" id="link-out" hidden><div class="clone"><input id="link-text" class="out" readonly aria-label="Link"><button type="button" class="btn" data-copy="link-text">Copy</button></div><div id="link-note" class="note"></div></div>`
    : "";
  const settings = ctx.owner
    ? `<h2>Settings</h2><div class="setting"><div><strong>Public</strong><div class="note">${r.public ? "Anyone can see this page and clone the code with its whole history. Every new commit is public at once." : r.folder ? "Off: only you see this repo. Turn on to let anyone see it and clone it, with its whole history, without a link." : "Off: only you see this repo. It holds all of the company&#39;s documents: making it public publishes all of them, with their whole history."}</div></div><button type="button" class="switch" role="switch" aria-checked="${r.public ? "true" : "false"}" aria-label="Public" data-act="public"><span class="switch-knob"></span></button></div><div class="setting"><div><strong>Clone links</strong><div class="note">Revoke ends every clone link made for you or a customer.${r.public ? " The public address keeps working." : ""}</div></div><button type="button" class="btn" data-act="revoke-links">Revoke all links</button></div>`
    : "";
  const more = page.fileTotal > page.files.length ? `<li class="meta">and ${page.fileTotal - page.files.length} more</li>` : "";
  const files = page.files.length
    ? `<ul class="files">${page.files.map((f) => `<li class="mono">${esc(f)}</li>`).join("")}${more}</ul>`
    : `<p class="empty">No files yet.</p>`;
  const commits =
    page.commits === null
      ? `<p class="empty">The history can&#39;t be read right now.</p>`
      : page.commits.length
        ? `<ul class="commits">${page.commits.map((c) => `<li><code>${esc(c.commit.slice(0, 7))}</code>${esc(c.message)} <span class="meta">&middot; ${when(c.at)}</span></li>`).join("")}</ul>`
        : `<p class="empty">No commits yet.</p>`;
  const body = `<div class="crumb"><a href="/">Repos</a> / ${name}</div>
<h1>${name}${badge(!!r.public)}</h1>
<p class="meta">Mirrors ${r.folder ? `the folder <code>${folderText(r.folder)}</code>` : "all documents"} of ${esc(ctx.companyName)}.</p>
<p class="meta">Last commit: ${lastCommitText(r)}</p>
<h2>Clone</h2>${clone}${out}
${settings}
<h2>Files (${page.fileTotal})</h2>${files}
<h2>Recent commits</h2>${commits}`;
  return shell(ctx, `${r.name} · ${ctx.companyName}`, body, ` data-repo="${name}"${r.folder ? "" : ' data-all-docs="1"'}`);
}

/** A short page: not found, sign in again, ... (no script). */
export function reposMessagePageHTML(title: string, text: string, link?: { href: string; label: string }): string {
  return shell(null, title, `<h1>${esc(title)}</h1><p class="meta">${esc(text)}</p>${link ? `<p class="note"><a href="${esc(link.href)}">${esc(link.label)}</a></p>` : ""}`);
}
