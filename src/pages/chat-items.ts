// Tool calls in the company chat and the task log: ONE item per call. The
// item shows what the AI does in plain words ("Publish booking", "Read
// docs/plan.md"), a spinner while its result hasn't arrived, then a check
// (or "!" when it failed) with the result folded into the same item
// (<details>: input and result inside).
//
// Rows are chat_message rows as the company DO stores them (llm-operator.ts,
// chatRunWriter): "message", "tool_call" and "tool_result", in order. A
// result goes with its call by callId; older rows have none, so there a
// result goes with the first open call of the same tool (and task).
//
// The labels never say what kind of app it is (a site, an app, an app with
// a database): the founder doesn't need that.
//
// A deletion (trash.ts) is one line, "Deleted app shop · Undo", in place of
// the item of a delete tool (deleteApp, deleteRepo, deleteDocuments) once
// its result came; other tools that put something in the trash (bash's
// files, a Git restore, an undo) get the line after their item. Undo is
// chatUndo (trash-box.ts, the dashboard); without it (the Tasks page) the
// line has no button.
//
// CHAT_ITEMS_SCRIPT is plain ES5 for the browser (the dashboard's chat and
// the Tasks page); it needs renderMarkdown only for text, not for the tool
// items. It also has chatFollower: follow the bottom of the list only while
// the reader is there, with a "New messages" button otherwise.
// scripts/check-dashboard.mjs runs it in Node.

export const CHAT_ITEMS_CSS = String.raw`
    .chat-tool {
      margin: 0 0 8px;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif;
      font-size: 12px;
      border: 1px solid #e3e6ec;
      border-radius: 6px;
      background: #f7f8fa;
      overflow: hidden;
    }
    .chat-tool > summary {
      list-style: none;
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 10px;
      color: #333;
      user-select: none;
    }
    .chat-tool > summary::-webkit-details-marker { display: none; }
    .chat-tool > summary::after { content: '\25B8'; margin-left: auto; padding-left: 6px; color: #999; font-size: 10px; transition: transform 0.15s; }
    .chat-tool[open] > summary::after { transform: rotate(90deg); }
    .chat-tool-state { flex: none; width: 14px; text-align: center; font-weight: 700; line-height: 1; }
    .chat-tool-done .chat-tool-state { color: #1e7e34; }
    .chat-tool-failed .chat-tool-state { color: #c0392b; }
    .chat-tool-stopped .chat-tool-state { color: #999; }
    .chat-tool-pending .chat-tool-state { color: #4a6fa5; }
    .chat-tool-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
    .chat-tool-note { flex: none; color: #888; }
    .chat-spin {
      display: inline-block;
      width: 10px;
      height: 10px;
      box-sizing: border-box;
      border: 2px solid currentColor;
      border-right-color: transparent;
      border-radius: 50%;
      animation: chat-spin 0.8s linear infinite;
      vertical-align: -1px;
    }
    @keyframes chat-spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .chat-spin { animation-duration: 2.4s; } }
    .chat-tool-body { padding: 4px 10px 8px; border-top: 1px solid #e3e6ec; background: #fff; }
    .chat-tool-part { font-size: 10px; text-transform: uppercase; letter-spacing: 0.5px; color: #888; margin: 6px 0 2px; }
    .chat-tool-body pre {
      margin: 0;
      font: 11px/1.4 'SF Mono', Monaco, Consolas, monospace;
      max-height: 200px;
      overflow: auto;
      white-space: pre-wrap;
      word-break: break-word;
      color: #333;
    }
    .chat-tool-wait { margin-top: 6px; color: #888; font-style: italic; }
    .chat-trash { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin: 0 0 8px; font: 13px -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; color: #555; }
    .chat-trash button { border: none; background: none; padding: 0; color: #2980b9; cursor: pointer; font: inherit; text-decoration: underline; }
    .chat-trash .chat-trash-error { color: #c0392b; }
    /* "New messages": the reader scrolled up while more came in (chatFollower) */
    .chat-jump {
      position: absolute;
      left: 50%;
      bottom: 12px;
      transform: translateX(-50%);
      z-index: 5;
      border: 1px solid #ccc;
      background: #fff;
      color: #111;
      border-radius: 16px;
      padding: 5px 12px;
      font: 13px -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif;
      cursor: pointer;
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.12);
    }
    .chat-jump[hidden] { display: none; }
    @media (prefers-color-scheme: dark) {
      .chat-tool { background: #1c1f24; border-color: #333; }
      .chat-trash { color: #aaa; }
      .chat-trash button { color: #6cb4f0; }
      .chat-jump { background: #2a2a2a; color: #eee; border-color: #444; }
      .chat-tool > summary { color: #ddd; }
      .chat-tool-body { background: #15171a; border-top-color: #333; }
      .chat-tool-body pre { color: #ccc; }
      .chat-tool-done .chat-tool-state { color: #6fcf6f; }
      .chat-tool-failed .chat-tool-state { color: #ff7b6b; }
      .chat-tool-pending .chat-tool-state { color: #6fa8dc; }
    }
`;

export const CHAT_ITEMS_SCRIPT = String.raw`
    var CHAT_TOOL_OPEN = {};
    /** Whole rows fetched for opened items (the list cuts big inputs and
     *  results: listRow in chat-log.ts). The page sets chatRowsUrl(ids)
     *  and chatOnFull() (paint again). */
    var CHAT_FULL = {}, CHAT_FULL_LOADING = {}, CHAT_FULL_GONE = {};
    var chatRowsUrl = null, chatOnFull = null;
    function chatToolToggle(el) {
      var k = el.getAttribute('data-call');
      if (k) CHAT_TOOL_OPEN[k] = el.open;
      var ids = el.getAttribute('data-rows');
      if (el.open && ids) chatLoadFull(ids.split(','));
    }
    function chatLoadFull(ids) {
      var want = [];
      for (var i = 0; i < ids.length; i++) if (ids[i] && !CHAT_FULL[ids[i]] && !CHAT_FULL_LOADING[ids[i]] && !CHAT_FULL_GONE[ids[i]]) want.push(ids[i]);
      if (!want.length || !chatRowsUrl) return;
      for (var j = 0; j < want.length; j++) CHAT_FULL_LOADING[want[j]] = true;
      var done = function() { for (var k = 0; k < want.length; k++) delete CHAT_FULL_LOADING[want[k]]; };
      fetch(chatRowsUrl(want), { credentials: 'include' })
        .then(function(r) { return r.json(); })
        .then(function(d) {
          var rows = (d && d.rows) || [];
          for (var k = 0; k < rows.length; k++) CHAT_FULL[rows[k].id] = rows[k].content;
          // Asked once: a row that didn't come back (deleted, cleared) is
          // shown as no longer available, never asked for again
          for (var g = 0; g < want.length; g++) if (!CHAT_FULL[want[g]]) CHAT_FULL_GONE[want[g]] = true;
          done();
          if (chatOnFull) chatOnFull();
        }, done);
    }
    function chatEsc(s) {
      return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }
    function chatParse(s) {
      try { var v = JSON.parse(s); return v && typeof v === 'object' ? v : {}; } catch (e) { return {}; }
    }

    /** Follows the bottom of a scrolling list (the chat, a task's log) only
     *  while the reader is there. A scroll up by the reader stops it, also a
     *  small one near the bottom; when more comes in then, the button
     *  (btn, "New messages") shows; scrolling back down to within 80px of
     *  the bottom, or the button, follows again. Only scrolls right after
     *  the reader's wheel, touch, key or pointer count, never our own.
     *  Use: var m = f.mark(); (change the content); f.after(m). */
    function chatFollower(el, btn, following) {
      var f = { following: following !== false, last: el.scrollTop, intentAt: 0 };
      function show(on) { if (btn) btn.hidden = !on; }
      function intent() { f.intentAt = Date.now(); }
      f.dist = function() { return el.scrollHeight - el.scrollTop - el.clientHeight; };
      f.stop = function() { f.following = false; };
      f.resume = function() { f.following = true; show(false); };
      f.toBottom = function() { el.scrollTop = el.scrollHeight; f.last = el.scrollTop; };
      /** The button: down, and follow again */
      f.jump = function() { f.resume(); f.toBottom(); };
      /** Not following, no button (another task opened) */
      f.reset = function(follow) { f.following = !!follow; show(false); f.last = el.scrollTop; };
      f.mark = function() { return el.scrollHeight; };
      f.after = function(before) {
        if (f.following) f.toBottom();
        else if (el.scrollHeight > before) show(true);
      };
      /** Older rows were put above: the rows in view stay in view */
      f.keep = function(fromBottom) { el.scrollTop = el.scrollHeight - fromBottom; f.last = el.scrollTop; };
      el.addEventListener('wheel', function(e) { intent(); if (e.deltaY < 0 && el.scrollTop > 0) f.stop(); }, { passive: true });
      el.addEventListener('touchstart', intent, { passive: true });
      el.addEventListener('touchmove', intent, { passive: true });
      el.addEventListener('pointerdown', intent);
      document.addEventListener('keydown', intent);
      el.addEventListener('scroll', function() {
        var top = el.scrollTop;
        if (Date.now() - f.intentAt < 1000) {
          // (moved up but now exactly at the bottom: the content got
          // shorter and the browser moved the view, not the reader)
          if (top < f.last - 1 && f.dist() > 1) f.stop();
          else if (f.dist() <= 80) f.resume();
        }
        f.last = top;
      });
      if (btn) btn.addEventListener('click', f.jump);
      return f;
    }

    /** Rows (oldest first) as items: {kind:'text', row} or one {kind:'tool'}
     *  per call, with its result when it came. A tool item knows its run
     *  (run_id), its rows, and whether the list cut them (cut). */
    function chatItems(rows) {
      var items = [], open = [];
      for (var i = 0; i < (rows || []).length; i++) {
        var r = rows[i];
        var full = r.id && CHAT_FULL[r.id];
        var content = full || r.content;
        var cut = !!r.cut && !full && !CHAT_FULL_GONE[r.id];
        var gone = !!r.cut && !full && !!CHAT_FULL_GONE[r.id];
        if (r.type === 'tool_call') {
          var c = chatParse(content);
          var it = { kind: 'tool', tool: String(c.tool || ''), input: c.input, callId: c.callId || null, task: r.task_id || null, run: r.run_id || null, rows: r.id ? [r.id] : [], cut: cut, gone: gone, key: String(c.callId || r.id || ('row' + i)), done: false, result: undefined };
          items.push(it);
          open.push(it);
        } else if (r.type === 'tool_result') {
          var p = chatParse(content);
          var match = null;
          for (var j = 0; j < open.length; j++) {
            var o = open[j];
            if (p.callId ? o.callId === p.callId : (!o.callId && o.tool === p.tool && o.task === (r.task_id || null))) {
              match = o;
              open.splice(j, 1);
              break;
            }
          }
          if (!match) {
            match = { kind: 'tool', tool: String(p.tool || ''), input: undefined, callId: p.callId || null, task: r.task_id || null, run: r.run_id || null, rows: [], cut: false, key: String(p.callId || r.id || ('row' + i)), done: false };
            items.push(match);
          }
          if (r.id) match.rows.push(r.id);
          if (cut) match.cut = true;
          if (gone) match.gone = true;
          match.done = true;
          match.result = 'result' in p ? p.result : p;
        } else {
          items.push({ kind: 'text', row: r });
        }
      }
      return items;
    }

    /** What the AI does, in a few plain words: a verb, and what it acts on. */
    var CHAT_TOOL_WORDS = {
      deployApp: ['Publish', 'app'], promoteApp: ['Put live', 'app'], rollbackApp: ['Roll back', 'app'], deleteApp: ['Delete', 'app'],
      testApp: ['Test', 'app'], appLogs: ['Read the logs of', 'app'], appUsage: ['Check the usage of', 'app'], appScriptRuns: ['Check the data scripts of', 'app'],
      queryAppDb: ['Look up data in', 'app'], runAppScript: ['Run a data script on', 'app'], runAppCron: ['Run a scheduled job of', 'app'], restoreAppDb: ['Restore the data of', 'app'],
      checkDomain: ['Check the domain of', 'app'], getAnalytics: ['Check visitors', 'app?'], listApps: ['Look at your apps'],
      readFile: ['Read', 'path'], writeFile: ['Write', 'path'], justBash: ['Work on files'],
      webSearch: ['Search the web', 'objective'], webFetch: ['Read a web page', 'url'], generateImage: ['Make an image', 'name'],
      sendMail: ['Send an email', 'subject'], listMail: ['Check the inbox'], readMail: ['Read an email'], draftReply: ['Draft a reply'], markNoReply: ['Mark an email as needing no reply'],
      sendMessage: ['Send you a message'], createTask: ['Add a task', 'title'], editTask: ['Update a task', 'title'], listTasks: ['Look at the tasks'],
      proposeCard: ['Ask you', 'title'], decideCard: ['Decide on a card'], listCards: ['Look at the cards'],
      requestSecret: ['Ask you for a key', 'name'], listSecrets: ['Look at the keys'], updateCompany: ['Update the company details'],
      createRepo: ['Make a Git repo', 'name'], commitFolder: ['Save a version of', 'repo'], repoHistory: ['Look at the history'], restoreFromRepo: ['Restore files'], repoCloneLink: ['Make a clone link'],
      deleteRepo: ['Delete the repo', 'repo'], deleteDocuments: ['Delete documents', 'folder'], restoreFromTrash: ['Restore from the trash'], listTrash: ['Look at the trash'],
      setupPayments: ['Set up payments'], stripeStatus: ['Check payments'], stripeEvents: ['Check payment events'], stripeBranding: ['Brand the checkout'], stripeTestEvent: ['Test a payment']
    };
    function chatToolLabel(tool, input) {
      var i = input && typeof input === 'object' ? input : {};
      var w = CHAT_TOOL_WORDS[tool];
      var verb = w ? w[0] : (String(tool || 'Step').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().replace(/^./, function(ch) { return ch.toUpperCase(); }));
      var what = w && w[1];
      var subject = '';
      if (what === 'app' || what === 'app?') {
        var app = typeof i.app === 'string' ? i.app : typeof i.name === 'string' ? i.name : '';
        subject = app === 'site' || (!app && what === 'app') ? 'the website' : app;
        if (tool === 'deployApp' && i.goLive === true) verb = 'Publish and put live';
        if (tool === 'getAnalytics' && subject) subject = 'of ' + subject;
      } else if (what && typeof i[what] === 'string') {
        subject = i[what];
        if (what === 'objective' || what === 'subject' || what === 'title' || what === 'name') subject = ': ' + subject;
      }
      subject = subject.replace(/\s+/g, ' ');
      if (subject.length > 70) subject = subject.slice(0, 69) + '…';
      return subject ? verb + (subject.charAt(0) === ':' ? '' : ' ') + subject : verb;
    }

    function chatPretty(v) {
      // Cut in the list (the whole value comes when the item is opened), or
      // cut when stored (over 64 KB)
      if (v && typeof v === 'object' && typeof v.start === 'string' && (v.cut === true || v.truncated === true)) {
        return v.start + '\n…' + (v.truncated === true ? ' (too long to keep: cut here)' : '');
      }
      var s;
      if (typeof v === 'string') s = v;
      else { try { s = JSON.stringify(v, null, 2); } catch (e) { s = String(v); } }
      s = s == null ? '' : String(s);
      return s.length > 20000 ? s.slice(0, 20000) + '\n…' : s;
    }
    function chatToolFailed(result) {
      return !!result && typeof result === 'object' && !(result instanceof Array) && typeof result.error === 'string';
    }

    /** Trash ids undone from this page: id -> what came back */
    var CHAT_UNDONE = {};
    var CHAT_TRASH_TOOLS = { deleteApp: 1, deleteRepo: 1, deleteDocuments: 1 };
    /** The "Deleted X · Undo" lines of a tool item's result ('' for none). */
    function chatTrashLines(it) {
      var r = it.done && it.result && typeof it.result === 'object' ? it.result : null;
      var list = r && r.trashed instanceof Array ? r.trashed : [];
      var html = '';
      for (var i = 0; i < list.length; i++) {
        var t = list[i] || {};
        if (typeof t.id !== 'string' || typeof t.line !== 'string') continue;
        var undo = CHAT_UNDONE[t.id] !== undefined
          ? '<span>' + chatEsc(CHAT_UNDONE[t.id]) + '</span>'
          : typeof chatUndo === 'function' ? '<button type="button" data-trash-id="' + chatEsc(t.id) + '" onclick="chatUndo(this)">Undo</button>' : '';
        html += '<div class="chat-trash"><span>' + chatEsc(t.line) + '</span>' + (undo ? '<span>·</span>' + undo : '') + '</div>';
      }
      return html;
    }

    /** One tool item. running: the item's own run is still going (the page
     *  knows which runs run), so a call without a result is waited for
     *  (spinner); otherwise it stopped before it. A deletion is one line
     *  (chatTrashLines). */
    function chatToolHTML(it, running) {
      var trash = chatTrashLines(it);
      if (trash && CHAT_TRASH_TOOLS[it.tool]) return trash;
      var state = it.done ? (chatToolFailed(it.result) ? 'failed' : 'done') : running ? 'pending' : 'stopped';
      var icon = state === 'pending' ? '<span class="chat-spin" aria-hidden="true"></span>' : state === 'failed' ? '!' : state === 'stopped' ? '–' : '✓';
      var note = state === 'pending' ? 'working' : state === 'failed' ? "didn't work" : state === 'stopped' ? 'stopped' : '';
      var body = (it.input !== undefined ? '<div class="chat-tool-part">Input</div><pre>' + chatEsc(chatPretty(it.input)) + '</pre>' : '')
        + (it.done
          ? '<div class="chat-tool-part">Result</div><pre>' + chatEsc(chatPretty(it.result)) + '</pre>'
          : '<div class="chat-tool-wait">' + (state === 'pending' ? 'Waiting for the result…' : 'No result: the run stopped before this step finished.') + '</div>');
      if (it.cut) body += '<div class="chat-tool-wait">Loading all of it\u2026</div>';
      else if (it.gone) body += '<div class="chat-tool-wait">The rest is no longer available.</div>';
      return '<details class="chat-tool chat-tool-' + state + '" data-call="' + chatEsc(it.key) + '"' + (it.cut && it.rows && it.rows.length ? ' data-rows="' + chatEsc(it.rows.join(',')) + '"' : '')
        + (CHAT_TOOL_OPEN[it.key] ? ' open' : '') + ' ontoggle="chatToolToggle(this)">'
        + '<summary><span class="chat-tool-state">' + icon + '</span><span class="chat-tool-label">' + chatEsc(chatToolLabel(it.tool, it.input)) + '</span>'
        + (note ? '<span class="chat-tool-note">' + note + '</span>' : '') + '</summary>'
        + '<div class="chat-tool-body">' + body + '</div></details>' + trash;
    }
`;
