// The "Secrets" card of the dashboard (third column, under the apps): API
// keys the founder adds for services the AI may use (see secrets.ts). No
// intro text; the rows say it themselves. Each saved key is one row: its
// name, a masked value field ("•••••••• set 2026-11-30"; typing a new value
// there replaces the key, and the row then says "Replaces the key set
// 2026-11-30") and a delete button, with one small line under it: the hosts
// bash sent it to lately and the apps that get it ("Used with api.resend.com
// 2 h ago · Apps: mailer", so odd use stands out). A value is never sent
// back to the browser. Under the saved keys are new rows (name | value; the
// placeholders say a .env can be pasted and the AI never sees the value),
// always at least one. Value fields are text fields masked with CSS
// (-webkit-text-security; type=password where a browser lacks it), so
// browsers don't offer to save them as passwords.
//
// Like a spreadsheet: Enter or Tab goes to the next field (a new row at the
// end), Enter on an empty new row saves, Backspace in an empty value goes
// back to the name and in an empty new row removes it, arrows up and down
// move between rows. Pasting a .env (NAME=value lines, `export`, quotes,
// comments) fills one row per key (an existing name fills its own row and
// is marked as replacing it); pasting NAME=value into a name field splits
// it. A value with a line break (a "\n" escape, a quoted value over lines)
// is never filled: its row gets an error, as the server keeps no line
// breaks. Save posts each filled row to the Secrets endpoint, one after the
// other (the server checks every name and value as before); the form is
// disabled meanwhile, rows that fail stay with their error. Rows not saved
// yet survive every redraw (a delete, an "Add key" card saved).
//
// secretsHTML renders on the server; SECRETS_SCRIPT has the same renderer
// for the browser (after a save or delete) and the handlers. Keep the two in
// sync (scripts/check-dashboard.mjs compares them and tests the .env parser).
import { escapeHtml } from "../types";

export interface SecretView {
  name: string;
  setAt: string;
  usedWith?: { host: string; at: string }[];
  apps?: string[];
}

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

const VALUE_ATTRS = `type="text" maxlength="4096" autocomplete="off" autocorrect="off" autocapitalize="off" data-1p-ignore data-lpignore="true" data-form-type="other" spellcheck="false"`;

function secretRowHTML(s: SecretView, now: number): string {
  const name = escapeHtml(String(s.name));
  const set = escapeHtml(String(s.setAt || "").slice(0, 10));
  const used = (s.usedWith || []).map((u) => escapeHtml(String(u.host)) + " " + escapeHtml(agoText(String(u.at), now))).join(", ");
  const apps = (s.apps || []).map((a) => escapeHtml(String(a))).join(", ");
  const meta = [used ? "Used with " + used : "", apps ? "Apps: " + apps : ""].filter(Boolean).join(" · ") || "Not used yet";
  return (
    `<div class="secret-row secret-saved" data-secret="${name}" data-set="${set}">` +
    `<input class="secret-input secret-name" name="name" type="text" value="${name}" readonly tabindex="-1" aria-label="Saved key ${name}">` +
    `<input class="secret-input secret-value" name="value" ${VALUE_ATTRS} placeholder="&bull;&bull;&bull;&bull;&bull;&bull;&bull;&bull; set ${set}" title="Type a new value to replace it" aria-label="New value for ${name}">` +
    `<button type="button" class="secret-x" data-secret="${name}" onclick="secretDelete(this)" title="Delete" aria-label="Delete ${name}">&times;</button>` +
    `<div class="item-meta secret-used">${meta}</div></div>`
  );
}

const NEW_ROW =
  `<div class="secret-row secret-new">` +
  `<input class="secret-input secret-name" name="name" type="text" placeholder="NAME or .env" maxlength="64" autocomplete="off" autocapitalize="characters" spellcheck="false" aria-label="Name of a new key">` +
  `<input class="secret-input secret-value" name="value" ${VALUE_ATTRS} placeholder="Value (AI never sees it)" aria-label="Value of a new key">` +
  `<button type="button" class="secret-x" onclick="secretRemoveRow(this)" title="Remove" aria-label="Remove this row">&times;</button></div>`;

const FORM_END =
  `${NEW_ROW}</div><div class="secret-foot"><button type="submit" class="card-btn card-btn-primary">Save</button>` +
  `<span id="secret-msg" class="item-meta" role="status"></span></div></form>`;

const FORM_START =
  `<form id="secret-form" class="secret-form" method="post" onsubmit="return secretSave(event)" onkeydown="secretKey(event)" onpaste="secretPaste(event)" oninput="secretInput(event)" autocomplete="off">` +
  `<div class="secret-rows">`;

export function secretsHTML(secrets: SecretView[] | undefined, now = Date.now()): string {
  const list = (secrets || []).map((s) => secretRowHTML(s, now)).join("");
  return `<div class="section" id="secrets"><h3>Secrets</h3>${FORM_START}${list}${FORM_END}</div>`;
}

export const SECRETS_CSS = `
    #secrets-box { padding-bottom: 24px; container-type: inline-size; }
    .secret-rows { display: flex; flex-direction: column; gap: 6px; }
    .secret-row { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 3fr) 22px; gap: 4px 6px; align-items: center; }
    .secret-row .secret-used, .secret-row .secret-err, .secret-row .secret-note { grid-column: 1 / -1; margin-top: -2px; word-break: break-word; }
    .secret-input { box-sizing: border-box; width: 100%; min-width: 0; height: 30px; padding: 0 8px; font: 13px -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; border: 1px solid #ccc; border-radius: 4px; background: transparent; color: inherit; }
    .secret-value { -webkit-text-security: disc; text-security: disc; }
    .secret-name { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; text-transform: uppercase; }
    .secret-name::placeholder { text-transform: none; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; font-size: 13px; }
    .secret-saved .secret-name { border-color: transparent; padding-left: 0; font-weight: 600; }
    .secret-replacing .secret-value { border-color: #b7791f; }
    .secret-row .secret-note { color: #9a6700; }
    .secret-bad .secret-input { border-color: #c0392b; }
    .secret-x { width: 22px; height: 22px; padding: 0; border: none; background: none; color: #999; font-size: 16px; line-height: 1; cursor: pointer; border-radius: 4px; }
    .secret-x:hover, .secret-x:focus-visible { color: inherit; background: rgba(127, 127, 127, 0.15); }
    .secret-foot { display: flex; align-items: center; gap: 10px; margin-top: 10px; }
    .secret-foot .item-meta, .secret-foot .card-error { margin-top: 0; }
    .secret-form[aria-busy="true"] { opacity: 0.6; }
    @container (max-width: 250px) {
      .secret-row { grid-template-columns: minmax(0, 1fr) 22px; }
      .secret-row .secret-value { grid-column: 1 / 2; }
    }
    @media (prefers-color-scheme: dark) { .secret-input { border-color: #444; } .secret-bad .secret-input { border-color: #e74c3c; } .secret-row .secret-note { color: #e0b252; } .secret-replacing .secret-value { border-color: #e0b252; } }
    @media (max-width: 899px) { #secrets-box { order: 3; } }`;

// Browser code (ES5, no template literals). Uses COMPANY_ID. secretEsc is
// escapeHtml (types.ts), so both renderers give the same HTML.
export const SECRETS_SCRIPT = String.raw`
    var SECRETS_FORM_START = ${JSON.stringify(FORM_START)};
    var SECRETS_FORM_END = ${JSON.stringify(FORM_END)};
    var SECRETS_NEW_ROW = ${JSON.stringify(NEW_ROW)};
    var SECRETS_VALUE_ATTRS = ${JSON.stringify(VALUE_ATTRS)};
    var SECRET_NO_BREAKS = "Line breaks aren't supported in a key.";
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
    function renderSecretRow(s, now) {
      var name = secretEsc(s.name);
      var set = secretEsc(String(s.setAt || '').slice(0, 10));
      var used = (s.usedWith || []).map(function(u) { return secretEsc(u.host) + ' ' + secretEsc(secretAgo(String(u.at), now)); }).join(', ');
      var apps = (s.apps || []).map(function(a) { return secretEsc(a); }).join(', ');
      var meta = [used ? 'Used with ' + used : '', apps ? 'Apps: ' + apps : ''].filter(Boolean).join(' · ') || 'Not used yet';
      return '<div class="secret-row secret-saved" data-secret="' + name + '" data-set="' + set + '">'
        + '<input class="secret-input secret-name" name="name" type="text" value="' + name + '" readonly tabindex="-1" aria-label="Saved key ' + name + '">'
        + '<input class="secret-input secret-value" name="value" ' + SECRETS_VALUE_ATTRS + ' placeholder="&bull;&bull;&bull;&bull;&bull;&bull;&bull;&bull; set ' + set + '" title="Type a new value to replace it" aria-label="New value for ' + name + '">'
        + '<button type="button" class="secret-x" data-secret="' + name + '" onclick="secretDelete(this)" title="Delete" aria-label="Delete ' + name + '">&times;</button>'
        + '<div class="item-meta secret-used">' + meta + '</div></div>';
    }
    function renderSecrets(secrets, now) {
      if (now === undefined) now = Date.now();
      return '<div class="section" id="secrets"><h3>Secrets</h3>' + SECRETS_FORM_START
        + (secrets || []).map(function(s) { return renderSecretRow(s, now); }).join('') + SECRETS_FORM_END + '</div>';
    }
    // The rest of a quoted value after its opening quote: { value, closed }.
    // In "" \n, \r, \" and \\ are escapes.
    function secretUnquote(s, q) {
      var val = '';
      for (var j = 0; j < s.length; j++) {
        var c = s.charAt(j);
        if (q === '"' && c === '\\' && j + 1 < s.length) {
          var e = s.charAt(++j);
          val += e === 'n' ? '\n' : e === 'r' ? '\r' : e === '"' || e === '\\' ? e : '\\' + e;
        } else if (c === q) return { value: val, closed: true };
        else val += c;
      }
      return { value: val, closed: false };
    }
    // A .env file: { keys: [{ name, value, error }], other }. NAME=value
    // lines, "export NAME=value", values in '', "" or backticks, " # comment"
    // after an unquoted value; blank lines and comments are skipped, other
    // lines counted. Names in capitals; a repeated name keeps its last value
    // in its first place. A value with a line break (an escape, or a quoted
    // value that a later line closes) gets an error and no value, as does a
    // quote that is never closed (the lines after it are read as usual).
    function secretParseEnv(text) {
      var LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=[ \t]*(.*)$/;
      var lines = String(text == null ? '' : text).replace(/^﻿/, '').split(/\r\n|\r|\n/);
      var keys = [], at = {}, other = 0;
      for (var i = 0; i < lines.length; i++) {
        if (/^\s*(#|$)/.test(lines[i])) continue;
        var m = LINE.exec(lines[i]);
        if (!m) { other++; continue; }
        var v = m[2], q = v.charAt(0), error = '';
        if (q === '"' || q === "'" || q === '${"`"}') {
          var u = secretUnquote(v.slice(1), q);
          if (u.closed) v = u.value;
          else {
            // A value over lines ends on a later line with the closing quote,
            // with no NAME=value line before it (a base64 line ending in "="
            // padding, as in a PEM, isn't one); otherwise the quote is
            // missing and the lines after it are read as usual
            var end = -1;
            for (var k = i + 1; k < lines.length && end < 0; k++) {
              var km = LINE.exec(lines[k]);
              if (km && km[2] && km[2].charAt(0) !== '=') break;
              if (!km && secretUnquote(lines[k], q).closed) end = k;
            }
            if (end < 0) error = 'Missing closing quote.';
            else { error = SECRET_NO_BREAKS; i = end; }
            v = '';
          }
        } else {
          v = v.replace(/(^|\s)#.*$/, '').trim();
        }
        if (/[\r\n]/.test(v)) { error = SECRET_NO_BREAKS; v = ''; }
        var name = m[1].toUpperCase(), key = { name: name, value: v, error: error };
        if (Object.prototype.hasOwnProperty.call(at, name)) keys[at[name]] = key;
        else { at[name] = keys.length; keys.push(key); }
      }
      return { keys: keys, other: other };
    }
    function secretForm() { return document.getElementById('secret-form'); }
    function secretRows() { var f = secretForm(); return f ? Array.prototype.slice.call(f.querySelectorAll('.secret-row')) : []; }
    function secretIsSaved(row) { return row.classList.contains('secret-saved'); }
    function secretNewRows() { return secretRows().filter(function(r) { return !secretIsSaved(r); }); }
    function secretSavedRow(name) { return secretRows().filter(function(r) { return secretIsSaved(r) && r.getAttribute('data-secret') === name; })[0] || null; }
    function secretRowName(row) { return secretIsSaved(row) ? row.getAttribute('data-secret') : String(row.querySelector('.secret-name').value || '').trim().toUpperCase(); }
    function secretCell(row, col) {
      var name = row.querySelector('.secret-name');
      return col === 0 && !name.readOnly ? name : row.querySelector('.secret-value');
    }
    function secretCol(el) { return el.classList.contains('secret-name') ? 0 : 1; }
    function secretRowEmpty(row) {
      var name = row.querySelector('.secret-name');
      return (name.readOnly || !name.value) && !row.querySelector('.secret-value').value;
    }
    function secretFocus(el) {
      if (!el) return;
      el.focus();
      try { var n = el.value.length; el.setSelectionRange(n, n); } catch (e) {}
    }
    // Masked text fields; type=password where a browser can't mask them
    function secretMaskFallback() {
      if (typeof CSS === 'undefined' || !CSS.supports || CSS.supports('-webkit-text-security', 'disc') || CSS.supports('text-security', 'disc')) return;
      var f = secretForm();
      if (f) Array.prototype.forEach.call(f.querySelectorAll('.secret-value'), function(el) { el.type = 'password'; });
    }
    function secretAddRow() {
      var box = secretForm().querySelector('.secret-rows');
      box.insertAdjacentHTML('beforeend', SECRETS_NEW_ROW);
      secretMaskFallback();
      return box.lastElementChild;
    }
    var secretErrN = 0;
    function secretMarkRow(row, error) {
      var err = row.querySelector('.secret-err');
      if (err) err.parentNode.removeChild(err);
      row.classList.toggle('secret-bad', !!error);
      var inputs = Array.prototype.slice.call(row.querySelectorAll('.secret-input')).filter(function(el) { return !el.readOnly; });
      if (error) {
        err = document.createElement('div');
        err.className = 'card-error secret-err';
        err.id = 'secret-err-' + (++secretErrN);
        err.textContent = error;
        row.appendChild(err);
      }
      inputs.forEach(function(el) {
        if (error) { el.setAttribute('aria-invalid', 'true'); el.setAttribute('aria-describedby', err.id); }
        else { el.removeAttribute('aria-invalid'); el.removeAttribute('aria-describedby'); }
      });
    }
    function secretRowError(row) { var e = row.querySelector('.secret-err'); return e ? e.textContent : ''; }
    // The saved key a row will replace on Save, or null: a saved row with a
    // new value, or a new row with a saved key's name
    function secretReplaces(row) {
      if (secretIsSaved(row)) return row.querySelector('.secret-value').value ? row : null;
      var name = secretRowName(row);
      return name ? secretSavedRow(name) : null;
    }
    // The "Replaces the key set ..." note and the value field's label
    function secretSync(row) {
      var saved = secretReplaces(row), note = row.querySelector('.secret-note');
      row.classList.toggle('secret-replacing', !!saved);
      if (saved) {
        if (!note) {
          note = document.createElement('div');
          note.className = 'item-meta secret-note';
          row.insertBefore(note, row.querySelector('.secret-err'));
        }
        note.textContent = 'Replaces the key set ' + saved.getAttribute('data-set') + '.';
      } else if (note) note.parentNode.removeChild(note);
      if (!secretIsSaved(row)) {
        var name = secretRowName(row);
        row.querySelector('.secret-value').setAttribute('aria-label', name ? 'Value for ' + name : 'Value of a new key');
        row.querySelector('.secret-x').setAttribute('aria-label', name ? 'Remove the row for ' + name : 'Remove this row');
      }
    }
    function secretRemoveRow(btn) {
      var row = btn.closest('.secret-row');
      var rows = secretRows(), i = rows.indexOf(row);
      if (secretNewRows().length > 1) {
        row.parentNode.removeChild(row);
        var to = secretRows()[Math.min(i, secretRows().length - 1)];
        secretFocus(secretCell(to, 0));
      } else {
        row.querySelector('.secret-name').value = '';
        row.querySelector('.secret-value').value = '';
        secretMarkRow(row, '');
        secretSync(row);
        secretFocus(row.querySelector('.secret-name'));
      }
    }
    function secretTrailingRow() {
      var news = secretNewRows(), last = news[news.length - 1];
      return last && secretRowEmpty(last) ? last : secretAddRow();
    }
    // Rows from a .env: an existing name fills its own row; the others go
    // into the row pasted into, then empty new rows, then new rows. A key
    // with an error gets its name and the error, no value. Returns counts.
    function secretFill(keys, target) {
      var targetUsed = false, n = { added: 0, replaces: 0, errors: 0 };
      keys.forEach(function(p) {
        var row = secretSavedRow(p.name) || secretNewRows().filter(function(r) { return secretRowName(r) === p.name; })[0] || null;
        if (!row && !targetUsed && !secretIsSaved(target)) { row = target; targetUsed = true; }
        if (!row) row = secretNewRows().filter(secretRowEmpty)[0] || secretAddRow();
        var name = row.querySelector('.secret-name');
        if (!name.readOnly) name.value = p.name;
        row.querySelector('.secret-value').value = p.error ? '' : p.value;
        secretMarkRow(row, p.error);
        secretSync(row);
        if (p.error) n.errors++;
        else if (secretReplaces(row)) n.replaces++;
        else n.added++;
      });
      secretFocus(secretTrailingRow().querySelector('.secret-name'));
      return n;
    }
    function secretCounts(n) {
      var parts = [];
      if (n.added) parts.push(n.added + ' new');
      if (n.replaces) parts.push(n.replaces + (n.replaces === 1 ? ' replaces an existing key' : ' replace existing keys'));
      if (n.errors) parts.push(n.errors + (n.errors === 1 ? ' has an error' : ' have an error'));
      return parts.join(', ');
    }
    function secretPaste(ev) {
      var t = ev.target;
      if (!t || !t.classList || !t.classList.contains('secret-input') || t.readOnly) return;
      var text = (ev.clipboardData || window.clipboardData).getData('text') || '';
      var row = t.closest('.secret-row'), multi = /[\r\n]/.test(text.replace(/^\s+|\s+$/g, ''));
      // One line into a value is a value (it may have an "=" in it)
      if (!multi && secretCol(t) === 1) return;
      var env = secretParseEnv(text);
      if (secretCol(t) === 1 && (env.other || !env.keys.length)) {
        // Into a value, only a .env with nothing else in it fills rows; other
        // text over lines is a value with line breaks (a PEM, say)
        ev.preventDefault();
        secretMarkRow(row, env.keys.length >= env.other ? 'Not every line is NAME=value. Paste a .env into a name field.' : SECRET_NO_BREAKS);
        if (row.querySelector('.secret-name').value) secretTrailingRow();
        return;
      }
      if (!env.keys.length) return;
      ev.preventDefault();
      var n = secretFill(env.keys, row);
      var total = n.added + n.replaces + n.errors;
      secretMsg(total === 1 && n.added === 1 ? '' : total + (total === 1 ? ' key' : ' keys') + ' ready to save: ' + secretCounts(n) + '.', false);
    }
    function secretInput(ev) {
      var t = ev.target;
      if (!t || !t.classList || !t.classList.contains('secret-input')) return;
      var row = t.closest('.secret-row');
      if (row.classList.contains('secret-bad')) secretMarkRow(row, '');
      secretSync(row);
    }
    function secretKey(ev) {
      var t = ev.target;
      if (!t || !t.classList || !t.classList.contains('secret-input') || ev.isComposing || ev.altKey || ev.ctrlKey || ev.metaKey) return;
      var row = t.closest('.secret-row'), rows = secretRows(), i = rows.indexOf(row), col = secretCol(t);
      var isNew = !secretIsSaved(row);
      if (ev.key === 'Enter' || (ev.key === 'Tab' && !ev.shiftKey)) {
        if (ev.key === 'Enter' && isNew && secretRowEmpty(row)) { ev.preventDefault(); secretSave(); return; }
        if (col === 0) { ev.preventDefault(); secretFocus(secretCell(row, 1)); return; }
        var next = rows[i + 1];
        if (!next) {
          if (secretRowEmpty(row)) return; // Tab on to Save
          next = secretAddRow();
        }
        ev.preventDefault();
        secretFocus(secretCell(next, 0));
      } else if (ev.key === 'Backspace' && !t.value && !ev.shiftKey) {
        if (col === 1) {
          var name = row.querySelector('.secret-name');
          if (!name.readOnly) { ev.preventDefault(); secretFocus(name); }
          return;
        }
        if (!isNew || !secretRowEmpty(row) || i === 0) return;
        ev.preventDefault();
        var prev = rows[i - 1];
        if (secretNewRows().length > 1) row.parentNode.removeChild(row);
        secretFocus(secretCell(prev, 1));
      } else if ((ev.key === 'ArrowUp' || ev.key === 'ArrowDown') && !ev.shiftKey) {
        var to = rows[i + (ev.key === 'ArrowDown' ? 1 : -1)];
        if (!to) return;
        ev.preventDefault();
        secretFocus(secretCell(to, col));
      }
    }
    function secretMsg(text, error) {
      var el = document.getElementById('secret-msg');
      if (!el) return;
      el.className = error ? 'card-error' : 'item-meta';
      el.textContent = text || '';
    }
    // What is typed and not saved yet: [{ name, value, error, saved }]
    // A row with something to keep: typed text, or a saved key with an error
    function secretPending(r) { return !secretRowEmpty(r) || (secretIsSaved(r) && !!secretRowError(r)); }
    function secretDrafts() {
      return secretRows().filter(secretPending).map(function(r) {
        return { name: secretRowName(r), value: String(r.querySelector('.secret-value').value || ''), error: secretRowError(r), saved: secretIsSaved(r) };
      });
    }
    // Put drafts back after a redraw: a saved key's new value into its row
    // (a new row if the key is gone), the others into new rows. Returns the
    // rows filled.
    function secretRestore(drafts) {
      var filled = drafts.map(function(d) {
        var row = (d.saved && secretSavedRow(d.name)) || secretNewRows().filter(secretRowEmpty)[0] || secretAddRow();
        var name = row.querySelector('.secret-name');
        if (!name.readOnly) name.value = d.name;
        row.querySelector('.secret-value').value = d.value;
        secretMarkRow(row, d.error || '');
        secretSync(row);
        return row;
      });
      if (secretForm()) secretTrailingRow();
      return filled;
    }
    function paintSecrets(secrets, message, error, drafts) {
      var box = document.getElementById('secrets-box');
      if (!box) return [];
      if (drafts === undefined) drafts = secretDrafts();
      box.innerHTML = renderSecrets(secrets);
      secretMaskFallback();
      var rows = secretRestore(drafts);
      secretMsg(message, error);
      return rows;
    }
    function secretBusy(on) {
      var f = secretForm();
      if (!f) return;
      f.setAttribute('aria-busy', on ? 'true' : 'false');
      Array.prototype.forEach.call(f.querySelectorAll('input, button'), function(el) { el.disabled = on; });
    }
    var secretSaving = false;
    function secretSave(ev) {
      if (ev && ev.preventDefault) ev.preventDefault();
      if (!secretForm() || !COMPANY_ID || secretSaving) return false;
      // Every row with something typed in it; a saved key only with a new value
      // (a row whose value a paste refused keeps its error and isn't sent)
      var todo = [], failed = [];
      secretRows().filter(secretPending).forEach(function(r) {
        var item = { row: r, name: secretRowName(r), value: String(r.querySelector('.secret-value').value || ''), saved: secretIsSaved(r), replace: secretIsSaved(r) || !!secretReplaces(r), error: secretRowError(r) };
        if (item.error && !item.value) failed.push(item);
        else { item.error = ''; todo.push(item); }
      });
      if (!todo.length) { secretMsg(failed.length ? 'Fix the rows marked in red first.' : 'Type a name and a value first.', !!failed.length); return false; }
      secretSaving = true;
      secretBusy(true);
      secretMsg('Saving…');
      var added = [], replaced = [], secrets = null, i = 0;
      function done(netError) {
        secretSaving = false;
        // Rows that weren't saved stay as they were, with their error
        var rest = failed.concat(todo.slice(i));
        var rows;
        if (secrets) rows = paintSecrets(secrets, '', false, rest);
        else {
          secretBusy(false);
          rest.forEach(function(f) { secretMarkRow(f.row, f.error); secretSync(f.row); });
          rows = rest.map(function(f) { return f.row; });
        }
        var text = [added.length ? 'Added ' + added.map(function(n) { return '$' + n; }).join(', ') + '.' : '', replaced.length ? 'Replaced ' + replaced.map(function(n) { return '$' + n; }).join(', ') + '.' : ''].filter(Boolean).join(' ');
        var notNew = failed.filter(function(f) { return !f.replace; }).length;
        var notReplaced = failed.filter(function(f) { return f.replace; }).map(function(f) { return '$' + f.name; });
        var fails = [notNew ? (notNew === 1 ? 'One key' : notNew + ' keys') + ' not saved.' : '', notReplaced.length ? notReplaced.join(', ') + ' not replaced.' : ''].filter(Boolean).join(' ');
        if (netError) secretMsg((text ? text + ' ' : '') + 'Network error, please try again.', true);
        else if (fails) secretMsg((text ? text + ' ' : '') + fails, true);
        else secretMsg(text);
        // The cursor to the first row not saved, else the empty row
        var first = rows[0];
        if (first) {
          var nm = first.querySelector('.secret-name');
          secretFocus(!nm.readOnly && (!nm.value || /name|letter/i.test(secretRowError(first))) ? nm : first.querySelector('.secret-value'));
        } else secretFocus(secretTrailingRow().querySelector('.secret-name'));
        if ((added.length || replaced.length) && typeof refreshDashboard === 'function') refreshDashboard();
      }
      function next() {
        if (i >= todo.length) { done(false); return; }
        var item = todo[i];
        fetch('/api/company/' + COMPANY_ID + '/secrets', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ name: item.name, value: item.value })
        })
          .then(function(r) { return r.json(); })
          .then(function(j) {
            i++;
            if (!j || j.error || !j.secrets) { item.error = (j && j.error) || 'Something went wrong, please try again.'; failed.push(item); }
            else { (item.replace ? replaced : added).push(j.secret.name); secrets = j.secrets; }
            next();
          })
          .catch(function() { done(true); });
      }
      next();
      return false;
    }
    function secretDelete(btn) {
      var name = btn.getAttribute('data-secret');
      if (!name || !COMPANY_ID) return;
      if (!confirm('Delete the secret ' + name + '? The AI and your apps can no longer use it.')) return;
      var at = secretRows().indexOf(btn.closest('.secret-row'));
      fetch('/api/company/' + COMPANY_ID + '/secrets/' + encodeURIComponent(name), { method: 'DELETE', credentials: 'include' })
        .then(function(r) { return r.json(); })
        .then(function(j) {
          if (!j || !j.secrets) { secretMsg((j && j.error) || 'Something went wrong, please try again.', true); return; }
          paintSecrets(j.secrets, 'Deleted ' + name + '.');
          var rows = secretRows(), to = rows[Math.min(at, rows.length - 1)];
          if (to) secretFocus(secretCell(to, 1));
        })
        .catch(function() { secretMsg('Network error, please try again.', true); });
    }
    secretMaskFallback();
`;
