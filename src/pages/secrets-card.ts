// The "Secrets" card of the dashboard (third column, under the apps and
// Code): API keys the founder adds for services the AI may use (see
// secrets.ts). Each shows its name, "•••• set on <date>", the hosts bash
// sent it to lately ("Used with api.resend.com, 2 h ago", so odd use stands
// out) and the apps that get it: a value is never sent back to the browser.
// Replace fills the form with the name (a new value is needed); Delete
// removes it. secretsHTML renders on the server; SECRETS_SCRIPT has the same
// renderer for the browser (after a save or delete) and the handlers. Keep
// the two in sync (scripts/check-dashboard.mjs compares them).
import { escapeHtml } from "../types";

export interface SecretView {
  name: string;
  setAt: string;
  usedWith?: { host: string; at: string }[];
  apps?: string[];
}

const INTRO =
  "API keys for services the AI may use, e.g. an email service. The AI never sees a key: it can put it in a request to a service, and an app gets it only when the AI lists it for that app. Check where each key was used.";

/** "just now", "5 min ago", "2 h ago", "3 days ago" (same in the browser). */
export function agoText(at: string, now: number): string {
  const t = Date.parse(at);
  if (!Number.isFinite(t)) return "";
  const s = Math.max(0, Math.floor((now - t) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return Math.floor(s / 60) + " min ago";
  if (s < 86400) return Math.floor(s / 3600) + " h ago";
  const d = Math.floor(s / 86400);
  return d + (d === 1 ? " day ago" : " days ago");
}

function secretRowHTML(s: SecretView, now: number): string {
  const name = escapeHtml(String(s.name));
  const used = (s.usedWith || []).map((u) => escapeHtml(String(u.host)) + ", " + escapeHtml(agoText(String(u.at), now))).join("; ");
  const apps = (s.apps || []).map((a) => escapeHtml(String(a))).join(", ");
  return (
    `<div class="section-item secret-row"><strong>${name}</strong>` +
    `<div class="item-meta">&bull;&bull;&bull;&bull; set on ${escapeHtml(String(s.setAt || "").slice(0, 10))}</div>` +
    `<div class="item-meta secret-used">${used ? `Used with ${used}` : "Not sent anywhere yet"}</div>` +
    (apps ? `<div class="item-meta">Apps that get it: ${apps}</div>` : "") +
    `<div class="card-actions"><button type="button" class="card-btn" data-secret="${name}" onclick="secretReplace(this)">Replace</button>` +
    `<button type="button" class="card-btn" data-secret="${name}" onclick="secretDelete(this)">Delete</button></div></div>`
  );
}

const FORM =
  `<div class="section-item"><form id="secret-form" class="secret-form" onsubmit="return secretSave(event)" autocomplete="off">` +
  `<input class="secret-input" name="name" type="text" placeholder="Name, e.g. RESEND_KEY" maxlength="64" autocomplete="off" autocapitalize="characters" spellcheck="false" required>` +
  `<input class="secret-input" name="value" type="password" placeholder="The key" maxlength="4096" autocomplete="off" data-1p-ignore data-lpignore="true" spellcheck="false" required>` +
  `<div class="card-actions"><button type="submit" class="card-btn card-btn-primary">Save secret</button></div>` +
  `</form><div id="secret-msg" class="item-meta" role="status"></div></div>`;

export function secretsHTML(secrets: SecretView[] | undefined, now = Date.now()): string {
  const list = (secrets || []).map((s) => secretRowHTML(s, now)).join("");
  return `<div class="section" id="secrets"><h3>Secrets</h3><div class="section-item item-meta">${INTRO}</div>${list}${FORM}</div>`;
}

export const SECRETS_CSS = `
    #secrets-box { padding-bottom: 24px; }
    .secret-form { display: flex; flex-direction: column; gap: 6px; }
    .secret-input { width: 100%; padding: 7px 8px; font: 13px -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; border: 1px solid #ccc; border-radius: 4px; background: transparent; color: inherit; }
    .secret-used { word-break: break-word; }
    @media (max-width: 899px) { #secrets-box { order: 3; } }`;

// Browser code (ES5, no template literals). Uses COMPANY_ID. secretEsc is
// escapeHtml (types.ts), so both renderers give the same HTML.
export const SECRETS_SCRIPT = String.raw`
    var SECRETS_INTRO = ${JSON.stringify(INTRO)};
    var SECRETS_FORM = ${JSON.stringify(FORM)};
    function secretEsc(s) {
      return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }
    function secretAgo(at, now) {
      var t = Date.parse(at);
      if (!isFinite(t)) return '';
      var s = Math.max(0, Math.floor((now - t) / 1000));
      if (s < 60) return 'just now';
      if (s < 3600) return Math.floor(s / 60) + ' min ago';
      if (s < 86400) return Math.floor(s / 3600) + ' h ago';
      var d = Math.floor(s / 86400);
      return d + (d === 1 ? ' day ago' : ' days ago');
    }
    function secretField(form, name) { return form.querySelector('[name="' + name + '"]'); }
    function renderSecretRow(s, now) {
      var name = secretEsc(s.name);
      var used = (s.usedWith || []).map(function(u) { return secretEsc(u.host) + ', ' + secretEsc(secretAgo(String(u.at), now)); }).join('; ');
      var apps = (s.apps || []).map(function(a) { return secretEsc(a); }).join(', ');
      return '<div class="section-item secret-row"><strong>' + name + '</strong>'
        + '<div class="item-meta">&bull;&bull;&bull;&bull; set on ' + secretEsc(String(s.setAt || '').slice(0, 10)) + '</div>'
        + '<div class="item-meta secret-used">' + (used ? 'Used with ' + used : 'Not sent anywhere yet') + '</div>'
        + (apps ? '<div class="item-meta">Apps that get it: ' + apps + '</div>' : '')
        + '<div class="card-actions"><button type="button" class="card-btn" data-secret="' + name + '" onclick="secretReplace(this)">Replace</button>'
        + '<button type="button" class="card-btn" data-secret="' + name + '" onclick="secretDelete(this)">Delete</button></div></div>';
    }
    function renderSecrets(secrets, now) {
      if (now === undefined) now = Date.now();
      return '<div class="section" id="secrets"><h3>Secrets</h3><div class="section-item item-meta">' + SECRETS_INTRO + '</div>'
        + (secrets || []).map(function(s) { return renderSecretRow(s, now); }).join('') + SECRETS_FORM + '</div>';
    }
    function secretMsg(text, error) {
      var el = document.getElementById('secret-msg');
      if (!el) return;
      el.className = error ? 'card-error' : 'item-meta';
      el.textContent = text || '';
    }
    function paintSecrets(secrets, message, error) {
      var box = document.getElementById('secrets-box');
      if (box) box.innerHTML = renderSecrets(secrets);
      secretMsg(message, error);
    }
    function secretSave(ev) {
      if (ev && ev.preventDefault) ev.preventDefault();
      var form = document.getElementById('secret-form');
      if (!form || !COMPANY_ID) return false;
      var name = String(secretField(form, 'name').value || '').trim().toUpperCase();
      var value = String(secretField(form, 'value').value || '');
      secretMsg('Saving…');
      fetch('/api/company/' + COMPANY_ID + '/secrets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ name: name, value: value })
      })
        .then(function(r) { return r.json(); })
        .then(function(j) {
          if (!j || j.error || !j.secrets) { secretMsg((j && j.error) || 'Something went wrong, please try again.', true); return; }
          paintSecrets(j.secrets, 'Saved ' + j.secret.name + '. The AI can use it as $' + j.secret.name + '.');
          if (typeof refreshDashboard === 'function') refreshDashboard();
        })
        .catch(function() { secretMsg('Network error, please try again.', true); });
      return false;
    }
    function secretReplace(btn) {
      var form = document.getElementById('secret-form');
      if (!form) return;
      secretField(form, 'name').value = btn.getAttribute('data-secret') || '';
      secretField(form, 'value').value = '';
      secretField(form, 'value').focus();
      secretMsg('Paste the new key and save: it replaces the old one.');
    }
    function secretDelete(btn) {
      var name = btn.getAttribute('data-secret');
      if (!name || !COMPANY_ID) return;
      if (!confirm('Delete the secret ' + name + '? The AI and your apps can no longer use it.')) return;
      fetch('/api/company/' + COMPANY_ID + '/secrets/' + encodeURIComponent(name), { method: 'DELETE', credentials: 'include' })
        .then(function(r) { return r.json(); })
        .then(function(j) {
          if (!j || !j.secrets) { secretMsg((j && j.error) || 'Something went wrong, please try again.', true); return; }
          paintSecrets(j.secrets, 'Deleted ' + name + '.');
        })
        .catch(function() { secretMsg('Network error, please try again.', true); });
    }
`;
