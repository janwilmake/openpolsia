// The trash on the dashboard (see trash.ts): what the AI deleted, for 7
// days, each with Restore and "Delete now"; and the Undo of the chat's
// "Deleted app shop · Undo" line (the line itself: chat-items.ts).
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
`;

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
    // Undo on the chat's line (chatTrashLines, chat-items.ts): it stays
    // "Restored ..." when the chat paints again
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
        var text = 'Restored ' + (j.restored || '');
        if (typeof CHAT_UNDONE === 'object') CHAT_UNDONE[btn.getAttribute('data-trash-id')] = text;
        line.innerHTML = '<span>' + cardEsc(line.firstChild ? line.firstChild.textContent : '') + '</span><span>·</span><span>' + cardEsc(text) + '</span>';
      });
    }
`;
