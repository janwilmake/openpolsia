// The "Secrets" card of the dashboard (third column, under the apps and
// Code): API keys the founder adds for services the AI may use from bash
// (see secrets.ts). Each shows its name, the hosts it may be sent to and
// "•••• set on <date>": a value is never sent back to the browser. Replace
// fills the form with the name and hosts (a new value is needed); Delete
// removes it. secretsHTML renders on the server; SECRETS_SCRIPT has the same
// renderer for the browser (after a save or delete) and the handlers. Keep
// the two in sync (scripts/check-dashboard.mjs compares them).
import { escapeHtml } from "../types";

export interface SecretView {
  name: string;
  hosts: string[];
  setAt: string;
}

const INTRO =
  "API keys for services the AI may use, e.g. a background remover. The AI never sees a key: it can only send it to the hosts you list.";

function secretRowHTML(s: SecretView): string {
  const name = escapeHtml(String(s.name));
  const hosts = escapeHtml((s.hosts || []).join(", "));
  return (
    `<div class="section-item secret-row"><strong>${name}</strong> <span class="item-meta">for ${hosts}</span>` +
    `<div class="item-meta">&bull;&bull;&bull;&bull; set on ${escapeHtml(String(s.setAt || "").slice(0, 10))}</div>` +
    `<div class="card-actions"><button type="button" class="card-btn" data-secret="${name}" data-hosts="${hosts}" onclick="secretReplace(this)">Replace</button>` +
    `<button type="button" class="card-btn" data-secret="${name}" onclick="secretDelete(this)">Delete</button></div></div>`
  );
}

const FORM =
  `<div class="section-item"><form id="secret-form" class="secret-form" onsubmit="return secretSave(event)" autocomplete="off">` +
  `<input class="secret-input" name="name" type="text" placeholder="Name, e.g. REMOVEBG_KEY" maxlength="64" autocomplete="off" autocapitalize="characters" spellcheck="false" required>` +
  `<input class="secret-input" name="value" type="password" placeholder="The key" maxlength="4096" autocomplete="new-password" spellcheck="false" required>` +
  `<input class="secret-input" name="hosts" type="text" placeholder="Host it is for, e.g. api.remove.bg" maxlength="600" autocomplete="off" autocapitalize="off" spellcheck="false" required>` +
  `<div class="card-actions"><button type="submit" class="card-btn card-btn-primary">Save secret</button></div>` +
  `</form><div id="secret-msg" class="item-meta" role="status"></div></div>`;

export function secretsHTML(secrets: SecretView[] | undefined): string {
  const list = (secrets || []).map(secretRowHTML).join("");
  return `<div class="section" id="secrets"><h3>Secrets</h3><div class="section-item item-meta">${INTRO}</div>${list}${FORM}</div>`;
}

export const SECRETS_CSS = `
    #secrets-box { padding-bottom: 24px; }
    .secret-form { display: flex; flex-direction: column; gap: 6px; }
    .secret-input { width: 100%; padding: 7px 8px; font: 13px -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; border: 1px solid #ccc; border-radius: 4px; background: transparent; color: inherit; }
    @media (max-width: 899px) { #secrets-box { order: 3; } }`;

// Browser code (ES5, no template literals). Uses COMPANY_ID. secretEsc is
// escapeHtml (types.ts), so both renderers give the same HTML.
export const SECRETS_SCRIPT = String.raw`
    var SECRETS_INTRO = ${JSON.stringify(INTRO)};
    var SECRETS_FORM = ${JSON.stringify(FORM)};
    function secretEsc(s) {
      return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }
    function secretField(form, name) { return form.querySelector('[name="' + name + '"]'); }
    function renderSecretRow(s) {
      var name = secretEsc(s.name);
      var hosts = secretEsc((s.hosts || []).join(', '));
      return '<div class="section-item secret-row"><strong>' + name + '</strong> <span class="item-meta">for ' + hosts + '</span>'
        + '<div class="item-meta">&bull;&bull;&bull;&bull; set on ' + secretEsc(String(s.setAt || '').slice(0, 10)) + '</div>'
        + '<div class="card-actions"><button type="button" class="card-btn" data-secret="' + name + '" data-hosts="' + hosts + '" onclick="secretReplace(this)">Replace</button>'
        + '<button type="button" class="card-btn" data-secret="' + name + '" onclick="secretDelete(this)">Delete</button></div></div>';
    }
    function renderSecrets(secrets) {
      return '<div class="section" id="secrets"><h3>Secrets</h3><div class="section-item item-meta">' + SECRETS_INTRO + '</div>'
        + (secrets || []).map(renderSecretRow).join('') + SECRETS_FORM + '</div>';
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
      var hosts = String(secretField(form, 'hosts').value || '').trim();
      secretMsg('Saving…');
      fetch('/api/company/' + COMPANY_ID + '/secrets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ name: name, value: value, hosts: hosts })
      })
        .then(function(r) { return r.json(); })
        .then(function(j) {
          if (!j || j.error || !j.secrets) { secretMsg((j && j.error) || 'Something went wrong, please try again.', true); return; }
          paintSecrets(j.secrets, 'Saved ' + j.secret.name + '. The AI can use it as $' + j.secret.name + ' for ' + j.secret.hosts.join(', ') + '.');
        })
        .catch(function() { secretMsg('Network error, please try again.', true); });
      return false;
    }
    function secretReplace(btn) {
      var form = document.getElementById('secret-form');
      if (!form) return;
      secretField(form, 'name').value = btn.getAttribute('data-secret') || '';
      secretField(form, 'hosts').value = btn.getAttribute('data-hosts') || '';
      secretField(form, 'value').value = '';
      secretField(form, 'value').focus();
      secretMsg('Paste the new key and save: it replaces the old one.');
    }
    function secretDelete(btn) {
      var name = btn.getAttribute('data-secret');
      if (!name || !COMPANY_ID) return;
      if (!confirm('Delete the secret ' + name + '? The AI can no longer use it.')) return;
      fetch('/api/company/' + COMPANY_ID + '/secrets/' + encodeURIComponent(name), { method: 'DELETE', credentials: 'include' })
        .then(function(r) { return r.json(); })
        .then(function(j) {
          if (!j || !j.secrets) { secretMsg((j && j.error) || 'Something went wrong, please try again.', true); return; }
          paintSecrets(j.secrets, 'Deleted ' + name + '.');
        })
        .catch(function() { secretMsg('Network error, please try again.', true); });
    }
`;
