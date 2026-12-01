// The "Secrets" card of the dashboard (third column, under the apps): API
// keys the founder adds for services the AI may use (see secrets.ts). No
// intro text; the rows say it themselves. Each saved key is one row: its
// name, a masked value field ("•••••••• set 2026-11-30"; typing a new value
// there replaces the key) and a delete button, with one small line under it:
// the hosts bash sent it to lately and the apps that get it ("Used with
// api.resend.com 2 h ago · Apps: mailer", so odd use stands out). A value is
// never sent back to the browser. Under the saved keys are new rows (name |
// value; the placeholders say a .env can be pasted and the AI never sees the
// value), always at least one.
//
// Like a spreadsheet: Enter or Tab goes to the next field (a new row at the
// end), Enter on an empty new row saves, Backspace in an empty value goes
// back to the name and in an empty new row removes it, arrows up and down
// move between rows. Pasting a .env (NAME=value lines, `export`, quotes,
// comments) fills one row per key (an existing name fills its own row, to
// replace it); pasting NAME=value into a name field splits it. Save posts
// each filled row to the Secrets endpoint, one after the other (the server
// checks every name and value as before); rows that fail stay with their
// error.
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

const VALUE_ATTRS = `type="password" maxlength="4096" autocomplete="off" data-1p-ignore data-lpignore="true" spellcheck="false"`;

function secretRowHTML(s: SecretView, now: number): string {
  const name = escapeHtml(String(s.name));
  const used = (s.usedWith || []).map((u) => escapeHtml(String(u.host)) + " " + escapeHtml(agoText(String(u.at), now))).join(", ");
  const apps = (s.apps || []).map((a) => escapeHtml(String(a))).join(", ");
  const meta = [used ? "Used with " + used : "", apps ? "Apps: " + apps : ""].filter(Boolean).join(" · ") || "Not used yet";
  return (
    `<div class="secret-row secret-saved" data-secret="${name}">` +
    `<input class="secret-input secret-name" name="name" type="text" value="${name}" readonly tabindex="-1" aria-label="Name">` +
    `<input class="secret-input secret-value" name="value" ${VALUE_ATTRS} placeholder="&bull;&bull;&bull;&bull;&bull;&bull;&bull;&bull; set ${escapeHtml(String(s.setAt || "").slice(0, 10))}" title="Type a new value to replace it" aria-label="New value for ${name}">` +
    `<button type="button" class="secret-x" tabindex="-1" data-secret="${name}" onclick="secretDelete(this)" title="Delete" aria-label="Delete ${name}">&times;</button>` +
    `<div class="item-meta secret-used">${meta}</div></div>`
  );
}

const NEW_ROW =
  `<div class="secret-row secret-new">` +
  `<input class="secret-input secret-name" name="name" type="text" placeholder="NAME or .env" maxlength="64" autocomplete="off" autocapitalize="characters" spellcheck="false" aria-label="Name">` +
  `<input class="secret-input secret-value" name="value" ${VALUE_ATTRS} placeholder="Value (AI never sees it)" aria-label="Value">` +
  `<button type="button" class="secret-x" tabindex="-1" onclick="secretRemoveRow(this)" title="Remove" aria-label="Remove row">&times;</button></div>`;

const FORM_END =
  `${NEW_ROW}</div><div class="secret-foot"><button type="submit" class="card-btn card-btn-primary">Save</button>` +
  `<span id="secret-msg" class="item-meta" role="status"></span></div></form>`;

const FORM_START =
  `<form id="secret-form" class="secret-form" onsubmit="return secretSave(event)" onkeydown="secretKey(event)" onpaste="secretPaste(event)" oninput="secretInput(event)" autocomplete="off">` +
  `<div class="secret-rows">`;

export function secretsHTML(secrets: SecretView[] | undefined, now = Date.now()): string {
  const list = (secrets || []).map((s) => secretRowHTML(s, now)).join("");
  return `<div class="section" id="secrets"><h3>Secrets</h3>${FORM_START}${list}${FORM_END}</div>`;
}

export const SECRETS_CSS = `
    #secrets-box { padding-bottom: 24px; container-type: inline-size; }
    .secret-rows { display: flex; flex-direction: column; gap: 6px; }
    .secret-row { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 3fr) 22px; gap: 4px 6px; align-items: center; }
    .secret-row .secret-used, .secret-row .secret-err { grid-column: 1 / -1; margin-top: -2px; word-break: break-word; }
    .secret-input { box-sizing: border-box; width: 100%; min-width: 0; height: 30px; padding: 0 8px; font: 13px -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; border: 1px solid #ccc; border-radius: 4px; background: transparent; color: inherit; }
    .secret-name { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; text-transform: uppercase; }
    .secret-name::placeholder { text-transform: none; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; font-size: 13px; }
    .secret-saved .secret-name { border-color: transparent; padding-left: 0; font-weight: 600; }
    .secret-bad .secret-input { border-color: #c0392b; }
    .secret-x { width: 22px; height: 22px; padding: 0; border: none; background: none; color: #999; font-size: 16px; line-height: 1; cursor: pointer; border-radius: 4px; }
    .secret-x:hover { color: inherit; background: rgba(127, 127, 127, 0.15); }
    .secret-foot { display: flex; align-items: center; gap: 10px; margin-top: 10px; }
    .secret-foot .item-meta, .secret-foot .card-error { margin-top: 0; }
    @container (max-width: 250px) {
      .secret-row { grid-template-columns: minmax(0, 1fr) 22px; }
      .secret-row .secret-value { grid-column: 1 / 2; }
    }
    @media (prefers-color-scheme: dark) { .secret-input { border-color: #444; } .secret-bad .secret-input { border-color: #e74c3c; } }
    @media (max-width: 899px) { #secrets-box { order: 3; } }`;

// Browser code (ES5, no template literals). Uses COMPANY_ID. secretEsc is
// escapeHtml (types.ts), so both renderers give the same HTML.
export const SECRETS_SCRIPT = String.raw`
    var SECRETS_FORM_START = ${JSON.stringify(FORM_START)};
    var SECRETS_FORM_END = ${JSON.stringify(FORM_END)};
    var SECRETS_NEW_ROW = ${JSON.stringify(NEW_ROW)};
    var SECRETS_VALUE_ATTRS = ${JSON.stringify(VALUE_ATTRS)};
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
      var used = (s.usedWith || []).map(function(u) { return secretEsc(u.host) + ' ' + secretEsc(secretAgo(String(u.at), now)); }).join(', ');
      var apps = (s.apps || []).map(function(a) { return secretEsc(a); }).join(', ');
      var meta = [used ? 'Used with ' + used : '', apps ? 'Apps: ' + apps : ''].filter(Boolean).join(' · ') || 'Not used yet';
      return '<div class="secret-row secret-saved" data-secret="' + name + '">'
        + '<input class="secret-input secret-name" name="name" type="text" value="' + name + '" readonly tabindex="-1" aria-label="Name">'
        + '<input class="secret-input secret-value" name="value" ' + SECRETS_VALUE_ATTRS + ' placeholder="&bull;&bull;&bull;&bull;&bull;&bull;&bull;&bull; set ' + secretEsc(String(s.setAt || '').slice(0, 10)) + '" title="Type a new value to replace it" aria-label="New value for ' + name + '">'
        + '<button type="button" class="secret-x" tabindex="-1" data-secret="' + name + '" onclick="secretDelete(this)" title="Delete" aria-label="Delete ' + name + '">&times;</button>'
        + '<div class="item-meta secret-used">' + meta + '</div></div>';
    }
    function renderSecrets(secrets, now) {
      if (now === undefined) now = Date.now();
      return '<div class="section" id="secrets"><h3>Secrets</h3>' + SECRETS_FORM_START
        + (secrets || []).map(function(s) { return renderSecretRow(s, now); }).join('') + SECRETS_FORM_END + '</div>';
    }
    // A .env file as [{ name, value }]: NAME=value lines, "export NAME=value",
    // values in '', "" or backticks (in "" \n, \r, \" and \\ are escapes, a
    // quoted value may run over lines), " # comment" after an unquoted value;
    // blank lines, comments and other lines are skipped; a repeated name
    // keeps its last value in its first place. Names in capitals.
    function secretParseEnv(text) {
      var lines = String(text == null ? '' : text).replace(/^﻿/, '').split(/\r\n|\r|\n/);
      var out = [], at = {};
      for (var i = 0; i < lines.length; i++) {
        var m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=[ \t]*(.*)$/.exec(lines[i]);
        if (!m) continue;
        var v = m[2], q = v.charAt(0);
        if (q === '"' || q === "'" || q === '${"`"}') {
          var rest = v.slice(1), val = '', closed = false;
          while (true) {
            for (var j = 0; j < rest.length; j++) {
              var c = rest.charAt(j);
              if (q === '"' && c === '\\' && j + 1 < rest.length) {
                var e = rest.charAt(++j);
                val += e === 'n' ? '\n' : e === 'r' ? '\r' : e === '"' || e === '\\' ? e : '\\' + e;
              } else if (c === q) { closed = true; break; }
              else val += c;
            }
            if (closed || i + 1 >= lines.length) break;
            rest = lines[++i];
            val += '\n';
          }
          v = val;
        } else {
          v = v.replace(/(^|\s)#.*$/, '').trim();
        }
        var name = m[1].toUpperCase();
        if (Object.prototype.hasOwnProperty.call(at, name)) out[at[name]].value = v;
        else { at[name] = out.length; out.push({ name: name, value: v }); }
      }
      return out;
    }
    function secretForm() { return document.getElementById('secret-form'); }
    function secretRows() { var f = secretForm(); return f ? Array.prototype.slice.call(f.querySelectorAll('.secret-row')) : []; }
    function secretNewRows() { return secretRows().filter(function(r) { return r.classList.contains('secret-new'); }); }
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
    function secretAddRow() {
      var box = secretForm().querySelector('.secret-rows');
      box.insertAdjacentHTML('beforeend', SECRETS_NEW_ROW);
      return box.lastElementChild;
    }
    function secretMarkRow(row, error) {
      var err = row.querySelector('.secret-err');
      if (err) err.parentNode.removeChild(err);
      row.classList.toggle('secret-bad', !!error);
      if (error) {
        err = document.createElement('div');
        err.className = 'card-error secret-err';
        err.textContent = error;
        row.appendChild(err);
      }
    }
    function secretRemoveRow(btn) {
      var row = btn.closest('.secret-row');
      if (secretNewRows().length > 1) row.parentNode.removeChild(row);
      else { row.querySelector('.secret-name').value = ''; row.querySelector('.secret-value').value = ''; secretMarkRow(row, ''); }
    }
    // Rows from a .env: an existing name fills its own row; the others go
    // into the row pasted into, then empty new rows, then new rows. One empty
    // row stays at the end, with the cursor in it.
    function secretFill(pairs, target) {
      var targetUsed = false;
      pairs.forEach(function(p) {
        var rows = secretRows(), row = null;
        for (var i = 0; i < rows.length && !row; i++) if (rows[i].querySelector('.secret-name').value.toUpperCase() === p.name) row = rows[i];
        if (!row && !targetUsed && target.classList.contains('secret-new')) { row = target; targetUsed = true; }
        if (!row) row = secretNewRows().filter(secretRowEmpty)[0] || secretAddRow();
        var name = row.querySelector('.secret-name');
        if (!name.readOnly) name.value = p.name;
        row.querySelector('.secret-value').value = p.value;
        secretMarkRow(row, '');
      });
      var news = secretNewRows(), last = news[news.length - 1];
      if (!last || !secretRowEmpty(last)) last = secretAddRow();
      secretFocus(last.querySelector('.secret-name'));
    }
    function secretPaste(ev) {
      var t = ev.target;
      if (!t || !t.classList || !t.classList.contains('secret-input') || t.readOnly) return;
      var text = (ev.clipboardData || window.clipboardData).getData('text') || '';
      var lines = text.replace(/^\s+|\s+$/g, '').split(/\r\n|\r|\n/).length;
      // One line into a value is a value (it may have an "=" in it)
      if (lines < 2 && secretCol(t) === 1) return;
      var pairs = secretParseEnv(text);
      if (!pairs.length) return;
      ev.preventDefault();
      secretFill(pairs, t.closest('.secret-row'));
      secretMsg(pairs.length === 1 ? '' : pairs.length + ' keys ready to save.');
    }
    function secretInput(ev) {
      var t = ev.target;
      if (t && t.classList && t.classList.contains('secret-input')) secretMarkRow(t.closest('.secret-row'), '');
    }
    function secretKey(ev) {
      var t = ev.target;
      if (!t || !t.classList || !t.classList.contains('secret-input') || ev.isComposing || ev.altKey || ev.ctrlKey || ev.metaKey) return;
      var row = t.closest('.secret-row'), rows = secretRows(), i = rows.indexOf(row), col = secretCol(t);
      var isNew = row.classList.contains('secret-new');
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
    function paintSecrets(secrets, message, error) {
      var box = document.getElementById('secrets-box');
      if (box) box.innerHTML = renderSecrets(secrets);
      secretMsg(message, error);
    }
    var secretSaving = false;
    function secretSave(ev) {
      if (ev && ev.preventDefault) ev.preventDefault();
      if (!secretForm() || !COMPANY_ID || secretSaving) return false;
      // Every row with something typed in it; a saved key only with a new value
      var todo = secretRows().filter(function(r) { return !secretRowEmpty(r); }).map(function(r) {
        return { row: r, name: String(r.querySelector('.secret-name').value || '').trim().toUpperCase(), value: String(r.querySelector('.secret-value').value || '') };
      });
      if (!todo.length) { secretMsg('Type a name and a value first.'); return false; }
      secretSaving = true;
      secretMsg('Saving…');
      var saved = [], failed = [], secrets = null, i = 0;
      function done(netError) {
        secretSaving = false;
        // Rows that weren't saved stay as they were, with their error
        var rest = failed.concat(todo.slice(i));
        if (secrets) {
          paintSecrets(secrets);
          rest.forEach(function(f) {
            var row = secretRows().filter(function(r) { return r.classList.contains('secret-saved') && r.getAttribute('data-secret') === f.name; })[0]
              || secretNewRows().filter(secretRowEmpty)[0] || secretAddRow();
            var name = row.querySelector('.secret-name');
            if (!name.readOnly) name.value = f.name;
            row.querySelector('.secret-value').value = f.value;
            f.row = row;
          });
        }
        rest.forEach(function(f) { secretMarkRow(f.row, f.error || ''); });
        var news = secretNewRows();
        if (!news.length || !secretRowEmpty(news[news.length - 1])) secretAddRow();
        var text = saved.length ? 'Saved ' + saved.map(function(n) { return '$' + n; }).join(', ') + '.' : '';
        if (netError) secretMsg((text ? text + ' ' : '') + 'Network error, please try again.', true);
        else if (failed.length) secretMsg((text ? text + ' ' : '') + (failed.length === 1 ? 'One key' : failed.length + ' keys') + ' not saved.', true);
        else secretMsg(text);
        if (saved.length && typeof refreshDashboard === 'function') refreshDashboard();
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
            if (!j || j.error || !j.secrets) failed.push({ row: item.row, name: item.name, value: item.value, error: (j && j.error) || 'Something went wrong, please try again.' });
            else { saved.push(j.secret.name); secrets = j.secrets; }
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
      fetch('/api/company/' + COMPANY_ID + '/secrets/' + encodeURIComponent(name), { method: 'DELETE', credentials: 'include' })
        .then(function(r) { return r.json(); })
        .then(function(j) {
          if (!j || !j.secrets) { secretMsg((j && j.error) || 'Something went wrong, please try again.', true); return; }
          paintSecrets(j.secrets, 'Deleted ' + name + '.');
        })
        .catch(function() { secretMsg('Network error, please try again.', true); });
    }
`;
