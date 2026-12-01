// The trash on the dashboard (see trash.ts): what the AI deleted, for 7
// days, each with Restore and "Delete now"; and in the chat, a deletion as
// one line, "Deleted app shop · Undo" (any tool result with `trashed`).
// trashBoxHTML renders on the server; TRASH_SCRIPT holds the same renderer
// for the browser plus the handlers. Keep the two in sync.

import { escapeHtml } from "../types";

interface TrashItem {
  id: string;
  kind: string;
  name: string;
  line: string;
  deletedAt: string;
  purgeAt: string;
}

/** The Trash box, or "" when the trash is empty. */
export function trashBoxHTML(items: TrashItem[] | undefined): string {
  if (!items || !items.length) return "";
  const rows = items
    .map(
      (t) =>
        `<div class="section-item trash-item" data-trash="${escapeHtml(t.id)}"><div>${escapeHtml(t.line)}</div>` +
        `<div class="item-meta">Deleted for good on ${escapeHtml(t.purgeAt.slice(0, 10))}</div>` +
        `<div class="card-actions"><button type="button" class="card-btn card-btn-primary" data-trash-id="${escapeHtml(t.id)}" onclick="trashRestore(this)">Restore</button>` +
        `<button type="button" class="card-btn" data-trash-id="${escapeHtml(t.id)}" onclick="trashPurge(this)">Delete now</button></div>` +
        `<div class="card-error" style="display:none"></div></div>`
    )
    .join("");
  return `<div class="section trash-box"><h3>Trash</h3><div class="item-meta trash-note">What the AI deleted stays here for 7 days.</div>${rows}</div>`;
}

export const TRASH_CSS = `
    #trash-box { padding-bottom: 24px; }
    .trash-note { margin-bottom: 4px; }
    .chat-trash { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 13px; color: #555; margin: 4px 0; }
    .chat-trash button { border: none; background: none; padding: 0; color: #2980b9; cursor: pointer; font: inherit; text-decoration: underline; }
    .chat-trash .chat-trash-error { color: #c0392b; }
    @media (max-width: 899px) { #trash-box { order: 5; } }
    @media (prefers-color-scheme: dark) {
      .chat-trash { color: #aaa; }
      .chat-trash button { color: #6cb4f0; }
    }`;

// Browser code (ES5, no template literals). Uses COMPANY_ID,
// refreshDashboard() and cardEsc() from the dashboard and "Needs you" scripts.
export const TRASH_SCRIPT = String.raw`
    function renderTrashBox(items) {
      if (!items || !items.length) return '';
      return '<div class="section trash-box"><h3>Trash</h3><div class="item-meta trash-note">What the AI deleted stays here for 7 days.</div>'
        + items.map(function(t) {
          return '<div class="section-item trash-item" data-trash="' + cardEsc(t.id) + '"><div>' + cardEsc(t.line) + '</div>'
            + '<div class="item-meta">Deleted for good on ' + cardEsc(String(t.purgeAt || '').slice(0, 10)) + '</div>'
            + '<div class="card-actions"><button type="button" class="card-btn card-btn-primary" data-trash-id="' + cardEsc(t.id) + '" onclick="trashRestore(this)">Restore</button>'
            + '<button type="button" class="card-btn" data-trash-id="' + cardEsc(t.id) + '" onclick="trashPurge(this)">Delete now</button></div>'
            + '<div class="card-error" style="display:none"></div></div>';
        }).join('') + '</div>';
    }
    function trashSend(btn, method, path, done) {
      var id = btn.getAttribute('data-trash-id');
      btn.disabled = true;
      fetch('/api/company/' + COMPANY_ID + '/trash/' + encodeURIComponent(id) + path, { method: method, credentials: 'include' })
        .then(function(r) { return r.json().then(function(j) { return { ok: r.ok, j: j }; }); })
        .then(function(res) {
          btn.disabled = false;
          done(res.ok ? null : ((res.j && res.j.error) || 'Something went wrong, please try again.'), res.j || {});
          if (res.ok) refreshDashboard();
        })
        .catch(function() { btn.disabled = false; done('Something went wrong, please try again.', {}); });
    }
    function trashItemError(btn, msg) {
      var item = btn.closest('.trash-item');
      var el = item && item.querySelector('.card-error');
      if (el) { el.textContent = msg || ''; el.style.display = msg ? '' : 'none'; }
    }
    function trashRestore(btn) {
      trashSend(btn, 'POST', '/restore', function(err) { trashItemError(btn, err); });
    }
    function trashPurge(btn) {
      if (!confirm('Delete this for good now? This can\'t be undone.')) return;
      trashSend(btn, 'DELETE', '', function(err) { trashItemError(btn, err); });
    }
    // The chat: a deletion is one line with Undo. Returns { only: true } for
    // a delete tool's call and result (shown instead of them), else the
    // lines to put before the usual block (bash: files it deleted).
    var TRASH_TOOLS = { deleteApp: 1, deleteRepo: 1, deleteDocuments: 1 };
    function chatTrash(m, parsed) {
      var r = (parsed && parsed.result) || {};
      var items = m.type === 'tool_result' && r && Array.isArray(r.trashed) ? r.trashed : [];
      var html = items.map(function(t) {
        return '<div class="chat-trash"><span>' + cardEsc(t.line) + '</span><span>·</span><button type="button" data-trash-id="' + cardEsc(t.id) + '" onclick="chatUndo(this)">Undo</button></div>';
      }).join('');
      if (parsed && TRASH_TOOLS[parsed.tool] && (m.type === 'tool_call' || items.length)) return { only: true, html: html };
      return { only: false, html: html };
    }
    function chatUndo(btn) {
      trashSend(btn, 'POST', '/restore', function(err, j) {
        var line = btn.parentNode;
        if (err) {
          var e = line.querySelector('.chat-trash-error') || document.createElement('span');
          e.className = 'chat-trash-error';
          e.textContent = err;
          line.appendChild(e);
          return;
        }
        line.innerHTML = '<span>' + cardEsc('Restored ' + (j.restored || '')) + '</span>';
      });
    }
`;
