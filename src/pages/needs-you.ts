// The "Needs you" section of the dashboard: the founder's pending cards with
// their buttons. needsYouHTML renders it on the server; NEEDS_YOU_SCRIPT
// holds the same renderer for the browser (refreshDashboard) plus the button
// handlers. Keep the two renderers in sync.
import { escapeHtml } from "../types";
import { isRepoCardKind, repoCardInner } from "./repos";

const short = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "…" : s);

function btn(id: string, action: string, label: string, primary = false, extra = "") {
  return `<button type="button" class="card-btn${primary ? " card-btn-primary" : ""}" data-card="${escapeHtml(id)}" data-action="${action}" onclick="cardAction(this)"${extra}>${label}</button>`;
}

function payloadHTML(p: any): string {
  // Keys starting with "_" are for the system (e.g. _action), not for the founder
  const keys = Object.keys(p || {}).filter((k) => !k.startsWith("_"));
  if (!keys.length) return "";
  return `<div class="card-payload">${keys
    .map((k) => `<div><span class="card-key">${escapeHtml(k)}:</span> ${escapeHtml(typeof p[k] === "string" ? p[k] : JSON.stringify(p[k]))}</div>`)
    .join("")}</div>`;
}

/** The inside of an "Add key" card (requestSecret, see secrets.ts): the
 *  name, a password field and Save, which posts the key straight to the
 *  Secrets endpoint (secretCardSave). The card never holds the value. */
function secretRequestInner(c: any, btnFn: typeof btn): string {
  const id = escapeHtml(String(c.id));
  const name = escapeHtml(String((c.payload || {}).name || ""));
  return (
    `<div class="item-meta">Key name: <strong>${name}</strong></div>` +
    `<form class="secret-card-form" data-card="${id}" data-secret="${name}" onsubmit="return secretCardSave(event, this)" autocomplete="off">` +
    `<input class="card-input" id="card-secret-${id}" data-card-input name="value" type="password" placeholder="Paste the key" maxlength="4096" autocomplete="off" data-1p-ignore data-lpignore="true" spellcheck="false" required>` +
    `<div class="item-meta">Stored encrypted. The AI can use it in requests and apps, but never sees it.</div>` +
    `<div class="card-actions"><button type="submit" class="card-btn card-btn-primary">Save key</button>${btnFn(c.id, "reject", "Not now")}</div></form>`
  );
}

function cardHTML(c: any): string {
  const id = escapeHtml(c.id);
  const p = c.payload || {};
  const sending = c.status === "sending";
  const body = c.body ? `<div class="item-desc card-body" id="card-body-${id}">${escapeHtml(String(c.body))}</div>` : `<div id="card-body-${id}"></div>`;
  const origin = c.origin === "customer_email" ? `<div class="item-meta">Drafted from a customer email</div>` : "";
  const error = c.result && !sending ? `<div class="card-error">${escapeHtml(short(String(c.result), 300))}</div>` : "";
  let inner = "";
  if (c.kind === "email_reply") {
    const opts: string[] = Array.isArray(p.toOptions) && p.toOptions.length > 1 ? p.toOptions.map(String) : [];
    const toLine = opts.length && !sending
      ? `<div class="item-meta card-to">Send to: ${opts
          .map((a, i) => `<label><input type="radio" name="card-to-${id}" value="${escapeHtml(a)}" data-card-to="${id}"${a === p.to ? " checked" : ""}> ${escapeHtml(a)} (${i === 0 ? "From" : "Reply-To"})</label>`)
          .join(" ")}</div>`
      : `<div class="item-meta">To: ${escapeHtml(String(p.to || ""))}</div>`;
    inner = `${toLine}<div class="item-meta">Subject: ${escapeHtml(String(p.subject || ""))}</div>${
      sending
        ? `<div class="card-post">${escapeHtml(String(p.body || ""))}</div><div class="item-meta card-sending">Sending…</div>`
        : `<textarea class="card-input" id="card-email-${id}" data-card-input rows="7">${escapeHtml(String(p.body || ""))}</textarea>
      <div class="card-actions">${btn(c.id, "approve", "Send", true)}${btn(c.id, "reject", "Reject")}</div>`
    }`;
  } else if (c.kind === "post") {
    const links = (c.links || [])
      .map((l: any) => `<a class="card-btn" href="${escapeHtml(String(l.url))}" target="_blank" rel="noopener noreferrer">${escapeHtml(String(l.label))}</a>`)
      .join("");
    inner = `<div class="card-post" id="card-view-${id}">${escapeHtml(String(p.text || ""))}${p.link ? `\n\n${escapeHtml(String(p.link))}` : ""}</div>
      <div class="card-edit" id="card-edit-${id}" style="display:none"><textarea class="card-input" id="card-text-${id}" data-card-input rows="6">${escapeHtml(String(p.text || ""))}</textarea>
        <div class="card-actions">${btn(c.id, "save", "Save", true)}${btn(c.id, "edit", "Cancel")}</div></div>
      <div class="card-actions" id="card-links-${id}">${links}${btn(c.id, "copy", "Copy text")}${btn(c.id, "edit", "Edit")}${btn(c.id, "done", "Mark as posted", true)}${btn(c.id, "reject", "Reject")}</div>`;
  } else if (isRepoCardKind(c.kind)) {
    inner = repoCardInner(c, btn);
  } else if (c.kind === "secret_request") {
    inner = secretRequestInner(c, btn);
  } else if (p._action) {
    // Founder-only actions of apps (put live, delete): what it does, then
    // approve or reject; no editing (see decideCard)
    const del = p._action === "delete_app";
    // Put an app's live database back to a restore point (apps.ts)
    const restore = p._action === "restore_app_db";
    // A live Stripe request the AI wants to send (stripe-tools.ts)
    const liveRequest = p._action === "stripe_live_request";
    const confirm = del
      ? ' data-confirm="Delete this app and everything it stored? This can\'t be undone."'
      : restore
        ? ' data-confirm="Put the live database back? Everything saved since that script ran is lost."'
        : liveRequest
          ? ' data-confirm="Send this to your live Stripe account? It uses real money or real prices."'
          : "";
    inner = c.status === "sending"
      ? `${payloadHTML(p)}<div class="item-meta card-sending">Working…</div>`
      : `${payloadHTML(p)}<div class="card-actions">${btn(c.id, "approve", actionLabel(p._action), true, confirm)}${btn(c.id, "reject", p._action === "stripe_onboard" ? "Not now" : "Reject")}</div>`;
  } else {
    inner = `${payloadHTML(p)}<div class="card-edit" id="card-edit-${id}" style="display:none"><textarea class="card-input" id="card-text-${id}" data-card-input rows="4">${escapeHtml(String(c.body || ""))}</textarea></div>
      <textarea class="card-input" id="card-answer-${id}" data-card-input rows="2" placeholder="Your answer (optional)"></textarea>
      <div class="card-actions">${btn(c.id, "approve", "Approve", true)}${btn(c.id, "edit", "Edit")}${btn(c.id, "reject", "Reject")}</div>`;
  }
  return `<div class="section-item card-item" id="card-${id}" data-kind="${escapeHtml(String(c.kind))}"><strong>${escapeHtml(String(c.title))}</strong>${origin}${body}${inner}<div class="card-error" id="card-error-${id}" style="display:none"></div>${error}</div>`;
}

/** The approve button of a founder-only card. */
function actionLabel(action: string): string {
  const labels: Record<string, string> = {
    delete_app: "Delete",
    restore_app_db: "Restore",
    allow_script_without_undo: "Allow",
    stripe_live_request: "Approve",
    stripe_branding_live: "Approve",
    stripe_app_rule: "Allow",
    stripe_onboard: "Verify with Stripe"
  };
  return labels[action] || "Put live";
}

const isOpen = (c: any) => c.status === "pending" || c.status === "sending";

/** Cards waiting for the founder, or "" when there are none. */
export function needsYouHTML(cards: any[] | undefined): string {
  const open = (cards || []).filter(isOpen);
  if (!open.length) return "";
  return `<div class="section needs-you" id="needs-you"><h3>Needs you <span class="needs-count">${open.length}</span></h3>${open.map(cardHTML).join("")}</div>`;
}

export function pendingCount(cards: any[] | undefined): number {
  return (cards || []).filter(isOpen).length;
}

export const NEEDS_YOU_CSS = `
    .needs-you h3 { border-bottom-color: #c0392b; }
    .needs-count { font-size: 12px; font-weight: 600; background: #c0392b; color: #fff; border-radius: 10px; padding: 1px 8px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; }
    .card-body { white-space: pre-wrap; }
    .card-post { white-space: pre-wrap; font-size: 13px; background: #f7f7f7; border-radius: 6px; padding: 8px 10px; margin-top: 8px; max-height: 180px; overflow-y: auto; word-break: break-word; }
    .card-input { width: 100%; margin-top: 8px; padding: 8px 10px; border: 1px solid #ccc; border-radius: 6px; font: 13px/1.5 -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; resize: vertical; background: #fff; color: #111; }
    .card-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
    .card-btn { display: inline-block; padding: 5px 10px; border: 1px solid #ccc; border-radius: 4px; background: #fff; color: #111; font: 12px -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; text-decoration: none; cursor: pointer; }
    .card-btn:hover { background: #f5f5f5; }
    .card-btn-primary { background: #111; color: #fff; border-color: #111; }
    .card-btn-primary:hover { background: #333; }
    .card-btn:disabled { opacity: 0.5; cursor: default; }
    .card-payload { margin-top: 6px; font-size: 13px; line-height: 1.5; white-space: pre-wrap; word-break: break-word; }
    .card-key { color: #888; }
    .card-to label { margin-right: 10px; cursor: pointer; }
    .card-sending { font-weight: 600; }
    .card-error { margin-top: 6px; font-size: 12px; color: #c0392b; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; }
    @media (prefers-color-scheme: dark) {
      .card-post { background: #1e1e1e; }
      .card-input { background: #1e1e1e; color: #e0e0e0; border-color: #444; }
      .card-btn { background: #1e1e1e; color: #e0e0e0; border-color: #444; }
      .card-btn:hover { background: #2a2a2a; }
      .card-btn-primary { background: #e0e0e0; color: #111; border-color: #e0e0e0; }
      .card-btn-primary:hover { background: #ccc; }
      .card-error { color: #e74c3c; }
    }`;

// Browser code (ES5, no template literals). Uses COMPANY_ID and
// refreshDashboard() from the dashboard script.
export const NEEDS_YOU_SCRIPT = String.raw`
    function cardEsc(s) {
      return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }
    function cardActionLabel(a) {
      var labels = { delete_app: 'Delete', restore_app_db: 'Restore', allow_script_without_undo: 'Allow', stripe_live_request: 'Approve', stripe_branding_live: 'Approve', stripe_app_rule: 'Allow', stripe_onboard: 'Verify with Stripe' };
      return labels[a] || 'Put live';
    }
    function cardShort(s, n) { s = String(s || ''); return s.length > n ? s.slice(0, n) + '…' : s; }
    function cardBtn(id, action, label, primary, extra) {
      return '<button type="button" class="card-btn' + (primary ? ' card-btn-primary' : '') + '" data-card="' + cardEsc(id) + '" data-action="' + action + '" onclick="cardAction(this)"' + (extra || '') + '>' + label + '</button>';
    }
    function cardPayload(p) {
      var keys = Object.keys(p || {}).filter(function(k) { return k.charAt(0) !== '_'; });
      if (!keys.length) return '';
      return '<div class="card-payload">' + keys.map(function(k) {
        return '<div><span class="card-key">' + cardEsc(k) + ':</span> ' + cardEsc(typeof p[k] === 'string' ? p[k] : JSON.stringify(p[k])) + '</div>';
      }).join('') + '</div>';
    }
    function renderCard(c) {
      var id = cardEsc(c.id);
      var p = c.payload || {};
      var sending = c.status === 'sending';
      var body = c.body ? '<div class="item-desc card-body" id="card-body-' + id + '">' + cardEsc(c.body) + '</div>' : '<div id="card-body-' + id + '"></div>';
      var origin = c.origin === 'customer_email' ? '<div class="item-meta">Drafted from a customer email</div>' : '';
      var error = c.result && !sending ? '<div class="card-error">' + cardEsc(cardShort(c.result, 300)) + '</div>' : '';
      var inner = '';
      if (c.kind === 'email_reply') {
        var opts = Array.isArray(p.toOptions) && p.toOptions.length > 1 ? p.toOptions.map(String) : [];
        var toLine = opts.length && !sending
          ? '<div class="item-meta card-to">Send to: ' + opts.map(function(a, i) {
              return '<label><input type="radio" name="card-to-' + id + '" value="' + cardEsc(a) + '" data-card-to="' + id + '"' + (a === p.to ? ' checked' : '') + '> ' + cardEsc(a) + ' (' + (i === 0 ? 'From' : 'Reply-To') + ')</label>';
            }).join(' ') + '</div>'
          : '<div class="item-meta">To: ' + cardEsc(p.to) + '</div>';
        inner = toLine + '<div class="item-meta">Subject: ' + cardEsc(p.subject) + '</div>' + (sending
          ? '<div class="card-post">' + cardEsc(p.body) + '</div><div class="item-meta card-sending">Sending…</div>'
          : '<textarea class="card-input" id="card-email-' + id + '" data-card-input rows="7">' + cardEsc(p.body) + '</textarea>'
            + '<div class="card-actions">' + cardBtn(c.id, 'approve', 'Send', true) + cardBtn(c.id, 'reject', 'Reject') + '</div>');
      } else if (c.kind === 'post') {
        var links = (c.links || []).map(function(l) {
          return '<a class="card-btn" href="' + cardEsc(l.url) + '" target="_blank" rel="noopener noreferrer">' + cardEsc(l.label) + '</a>';
        }).join('');
        inner = '<div class="card-post" id="card-view-' + id + '">' + cardEsc(p.text) + (p.link ? '\n\n' + cardEsc(p.link) : '') + '</div>'
          + '<div class="card-edit" id="card-edit-' + id + '" style="display:none"><textarea class="card-input" id="card-text-' + id + '" data-card-input rows="6">' + cardEsc(p.text) + '</textarea>'
          + '<div class="card-actions">' + cardBtn(c.id, 'save', 'Save', true) + cardBtn(c.id, 'edit', 'Cancel') + '</div></div>'
          + '<div class="card-actions" id="card-links-' + id + '">' + links + cardBtn(c.id, 'copy', 'Copy text') + cardBtn(c.id, 'edit', 'Edit') + cardBtn(c.id, 'done', 'Mark as posted', true) + cardBtn(c.id, 'reject', 'Reject') + '</div>';
      } else if (isRepoCardKind(c.kind)) {
        inner = renderRepoCardInner(c);
      } else if (c.kind === 'secret_request') {
        inner = renderSecretRequestInner(c);
      } else if (p._action) {
        var del = p._action === 'delete_app';
        var restore = p._action === 'restore_app_db';
        var liveRequest = p._action === 'stripe_live_request';
        var confirm = del
          ? ' data-confirm="Delete this app and everything it stored? This can&#39;t be undone."'
          : restore
            ? ' data-confirm="Put the live database back? Everything saved since that script ran is lost."'
            : liveRequest
              ? ' data-confirm="Send this to your live Stripe account? It uses real money or real prices."'
              : '';
        inner = c.status === 'sending'
          ? cardPayload(p) + '<div class="item-meta card-sending">Working…</div>'
          : cardPayload(p) + '<div class="card-actions">' + cardBtn(c.id, 'approve', cardActionLabel(p._action), true, confirm) + cardBtn(c.id, 'reject', p._action === 'stripe_onboard' ? 'Not now' : 'Reject') + '</div>';
      } else {
        inner = cardPayload(p) + '<div class="card-edit" id="card-edit-' + id + '" style="display:none"><textarea class="card-input" id="card-text-' + id + '" data-card-input rows="4">' + cardEsc(c.body) + '</textarea></div>'
          + '<textarea class="card-input" id="card-answer-' + id + '" data-card-input rows="2" placeholder="Your answer (optional)"></textarea>'
          + '<div class="card-actions">' + cardBtn(c.id, 'approve', 'Approve', true) + cardBtn(c.id, 'edit', 'Edit') + cardBtn(c.id, 'reject', 'Reject') + '</div>';
      }
      return '<div class="section-item card-item" id="card-' + id + '" data-kind="' + cardEsc(c.kind) + '"><strong>' + cardEsc(c.title) + '</strong>' + origin + body + inner
        + '<div class="card-error" id="card-error-' + id + '" style="display:none"></div>' + error + '</div>';
    }
    function renderSecretRequestInner(c) {
      var id = cardEsc(c.id);
      var name = cardEsc((c.payload || {}).name || '');
      return '<div class="item-meta">Key name: <strong>' + name + '</strong></div>'
        + '<form class="secret-card-form" data-card="' + id + '" data-secret="' + name + '" onsubmit="return secretCardSave(event, this)" autocomplete="off">'
        + '<input class="card-input" id="card-secret-' + id + '" data-card-input name="value" type="password" placeholder="Paste the key" maxlength="4096" autocomplete="off" data-1p-ignore data-lpignore="true" spellcheck="false" required>'
        + '<div class="item-meta">Stored encrypted. The AI can use it in requests and apps, but never sees it.</div>'
        + '<div class="card-actions"><button type="submit" class="card-btn card-btn-primary">Save key</button>' + cardBtn(c.id, 'reject', 'Not now') + '</div></form>';
    }
    // "Add key" card: the key goes to the Secrets endpoint (as from the
    // Secrets card), never to the card; saving closes the card
    function secretCardSave(ev, form) {
      if (ev && ev.preventDefault) ev.preventDefault();
      var id = form.getAttribute('data-card');
      var name = form.getAttribute('data-secret');
      var input = form.querySelector('input[name="value"]');
      if (!id || !name || !input || !COMPANY_ID) return false;
      cardError(id, '');
      setCardBusy(id, true);
      fetch('/api/company/' + COMPANY_ID + '/secrets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ name: name, value: String(input.value || '') })
      }).then(function(r) { return r.json(); })
        .then(function(j) {
          if (!j || j.error || !j.secrets) { setCardBusy(id, false); cardError(id, (j && j.error) || 'Something went wrong, please try again.'); return; }
          input.value = '';
          input.defaultValue = '';
          if (typeof paintSecrets === 'function') paintSecrets(j.secrets, 'Saved ' + j.secret.name + '. The AI can use it as $' + j.secret.name + '.');
          refreshDashboard();
        })
        .catch(function() { setCardBusy(id, false); cardError(id, 'Network error, please try again.'); });
      return false;
    }
    function renderNeedsYou(cards) {
      var open = (cards || []).filter(function(c) { return c.status === 'pending' || c.status === 'sending'; });
      document.title = (open.length ? '(' + open.length + ') ' : '') + 'Dashboard — Open Polsia';
      if (!open.length) return '';
      return '<div class="section needs-you" id="needs-you"><h3>Needs you <span class="needs-count">' + open.length + '</span></h3>' + open.map(renderCard).join('') + '</div>';
    }

    // Keep what the founder typed (and open editors) when the dashboard re-renders
    function saveCardState(root) {
      var state = { values: {}, open: [], focus: null, sel: null, to: {} };
      root.querySelectorAll('input[data-card-to]').forEach(function(r) {
        if (r.checked && !r.defaultChecked) state.to[r.name] = r.value;
      });
      root.querySelectorAll('[data-card-input]').forEach(function(i) {
        if (i.value !== i.defaultValue) state.values[i.id] = i.value;
      });
      root.querySelectorAll('.card-edit').forEach(function(e) {
        if (e.style.display !== 'none') state.open.push(e.id);
      });
      var a = document.activeElement;
      if (a && a.hasAttribute && a.hasAttribute('data-card-input')) { state.focus = a.id; state.sel = [a.selectionStart, a.selectionEnd]; }
      return state;
    }
    function restoreCardState(state) {
      Object.keys(state.values).forEach(function(k) { var i = document.getElementById(k); if (i) i.value = state.values[k]; });
      document.querySelectorAll('input[data-card-to]').forEach(function(r) { if (state.to[r.name] !== undefined) r.checked = r.value === state.to[r.name]; });
      state.open.forEach(function(k) { var e = document.getElementById(k); if (e) setCardEditing(k.slice('card-edit-'.length), true, true); });
      if (state.focus) { var f = document.getElementById(state.focus); if (f) { f.focus(); try { f.setSelectionRange(state.sel[0], state.sel[1]); } catch (e) {} } }
    }

    function setCardEditing(id, on, noFocus) {
      var box = document.getElementById('card-edit-' + id);
      if (!box) return;
      box.style.display = on ? '' : 'none';
      var view = document.getElementById('card-view-' + id) || document.getElementById('card-body-' + id);
      if (view) view.style.display = on ? 'none' : '';
      var links = document.getElementById('card-links-' + id);
      if (links) links.style.display = on ? 'none' : '';
      if (on && !noFocus) { var t = document.getElementById('card-text-' + id); if (t) t.focus(); }
    }
    function cardEditing(id) {
      var box = document.getElementById('card-edit-' + id);
      return !!box && box.style.display !== 'none';
    }
    function cardError(id, text) {
      var e = document.getElementById('card-error-' + id);
      if (!e) return;
      e.textContent = text || '';
      e.style.display = text ? '' : 'none';
    }
    function setCardBusy(id, busy) {
      var item = document.getElementById('card-' + id);
      if (item) item.querySelectorAll('button').forEach(function(b) { b.disabled = busy; });
    }

    function cardAction(btn) {
      var id = btn.getAttribute('data-card');
      var action = btn.getAttribute('data-action');
      var item = document.getElementById('card-' + id);
      if (!item || !COMPANY_ID) return;
      var kind = item.getAttribute('data-kind');
      var textBox = document.getElementById('card-text-' + id);

      if (action === 'edit') { setCardEditing(id, !cardEditing(id)); return; }
      if (action === 'copy') {
        var text = textBox ? textBox.value : '';
        if (navigator.clipboard) navigator.clipboard.writeText(text).then(function() { btn.textContent = 'Copied'; setTimeout(function() { btn.textContent = 'Copy text'; }, 1500); });
        return;
      }

      var path = 'decide';
      var req = { action: action };
      if (action === 'save') {
        path = 'edit';
        req = { edits: { payload: { text: textBox ? textBox.value : '' } } };
      } else if (kind === 'email_reply') {
        var draft = document.getElementById('card-email-' + id);
        req.edits = { payload: {} };
        if (draft) req.edits.payload.body = draft.value;
        var picked = item.querySelector('input[data-card-to]:checked');
        if (picked) req.edits.payload.to = picked.value;
        var toText = picked ? picked.value : ((item.querySelector('.item-meta') || {}).textContent || '').replace(/^To: /, '');
        if (action === 'approve' && !confirm('Send this email to ' + (toText || 'the customer') + '?')) return;
      } else if (isRepoCardKind(kind)) {
        if (action === 'approve' && !confirm(repoCardConfirmText(kind))) return;
      } else if (btn.getAttribute('data-confirm')) {
        // A founder-only app card that deletes something: confirm first
        if (action === 'approve' && !confirm(btn.getAttribute('data-confirm'))) return;
      } else if (kind === 'post') {
        if (cardEditing(id) && textBox) req.edits = { payload: { text: textBox.value } };
      } else {
        var answer = document.getElementById('card-answer-' + id);
        if (answer && answer.value.trim()) req.answer = answer.value.trim();
        if (cardEditing(id) && textBox) req.edits = { body: textBox.value };
      }
      if (action === 'reject' && !confirm('Reject this card?')) return;

      cardError(id, '');
      setCardBusy(id, true);
      if (isRepoCardKind(kind) && action === 'approve') repoCardBusy(btn, kind);
      fetch('/api/company/' + COMPANY_ID + '/cards/' + encodeURIComponent(id) + '/' + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(req)
      }).then(function(r) { return r.json().then(function(j) { return { ok: r.ok, j: j }; }); })
        .then(function(res) {
          if (!res.ok) { setCardBusy(id, false); repoCardIdle(btn); cardError(id, (res.j && res.j.error) || 'Something went wrong, please try again.'); return; }
          if (path === 'edit') { var ta = document.getElementById('card-text-' + id); if (ta) ta.defaultValue = ta.value; setCardEditing(id, false); }
          if (res.j && res.j.link) repoShowLink(res.j.link);
          // Stripe's verification (setupPayments): the founder goes there now
          if (res.j && typeof res.j.url === 'string' && /^https:\/\/connect\.stripe\.com\//.test(res.j.url)) { window.location.href = res.j.url; return; }
          refreshDashboard();
        })
        .catch(function() { setCardBusy(id, false); repoCardIdle(btn); cardError(id, 'Network error, please try again.'); });
    }
`;
