// Markdown for AI messages, shared by the chat (dashboard) and the task
// pages so both look the same. Client-side: MARKDOWN_SCRIPT defines
// renderMarkdown(text) (escapes first, then adds markup; links only for
// http(s) and open in a new tab), MARKDOWN_CSS styles .rendered-md in light
// and dark mode.

// String.raw: the script is inserted into pages as is (no template escaping).
export const MARKDOWN_SCRIPT = String.raw`
    function mdEsc(s) {
      var d = document.createElement('div');
      d.textContent = s == null ? '' : String(s);
      return d.innerHTML;
    }
    function mdLink(href, label) {
      return '<a href="' + href.replace(/"/g, '&quot;') + '" target="_blank" rel="noopener noreferrer">' + label + '</a>';
    }
    function renderMarkdown(text) {
      // Code and links are set aside (\u0001 = block, \u0002 = inline) so
      // the other rules don't touch them, and put back at the end
      var kept = [];
      function keep(html, block) { kept.push(html); return (block ? '\u0001' : '\u0002') + (kept.length - 1) + (block ? '\u0001' : '\u0002'); }
      var html = mdEsc(text);
      html = html.replace(/\`\`\`[a-zA-Z0-9_-]*\n?([\s\S]*?)\`\`\`/g, function(_, c) { return keep('<pre><code>' + c.replace(/\n$/, '') + '</code></pre>', true); });
      html = html.replace(/\`([^\`\n]+)\`/g, function(_, c) { return keep('<code>' + c + '</code>'); });
      html = html.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)"'<>]+)\)/g, function(_, t, u) { return keep(mdLink(u, t)); });
      html = html.replace(/https?:\/\/(?:(?!&lt;|&gt;)[^\s"'<>\u0001\u0002])+/g, function(u) {
        var trail = '';
        while (/[.,;:!?'\]]$/.test(u) || (/\)$/.test(u) && u.indexOf('(') < 0)) { trail = u.slice(-1) + trail; u = u.slice(0, -1); }
        return keep(mdLink(u, u)) + trail;
      });
      html = html.replace(/^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/gm, '<hr>');
      html = html.replace(/^### (.+)$/gm, '<h3>$1</h3>');
      html = html.replace(/^## (.+)$/gm, '<h2>$1</h2>');
      html = html.replace(/^# (.+)$/gm, '<h1>$1</h1>');
      html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
      html = html.replace(/(^|[^*\w])\*(?!\s)(.+?)\*(?!\w)/g, '$1<em>$2</em>');
      html = html.replace(/^&gt; (.+)$/gm, '<blockquote>$1</blockquote>');
      html = html.replace(/^\s*[-*] (.+)$/gm, '<li>$1</li>');
      html = html.replace(/^\s*\d+[.)] (.+)$/gm, '<li class="ol">$1</li>');
      html = html.replace(/((?:<li>.*<\/li>\n?)+)/g, '<ul>$1</ul>');
      html = html.replace(/((?:<li class="ol">.*<\/li>\n?)+)/g, '<ol>$1</ol>');
      html = html.replace(/((?:^\|.+\|[ \t]*$\n?)+)/gm, function(table) {
        var rows = table.trim().split('\n').filter(function(r) { return r.trim(); });
        var sepIdx = -1;
        for (var i = 0; i < rows.length; i++) {
          if (/^\|[\s:|-]+\|$/.test(rows[i].trim()) && /---/.test(rows[i])) { sepIdx = i; break; }
        }
        if (sepIdx < 1) return table;
        var cells = function(r) { return r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(function(c) { return c.trim(); }); };
        var head = '<thead><tr>' + cells(rows[sepIdx - 1]).map(function(c) { return '<th>' + c + '</th>'; }).join('') + '</tr></thead>';
        var body = rows.slice(sepIdx + 1).map(function(r) { return '<tr>' + cells(r).map(function(c) { return '<td>' + c + '</td>'; }).join('') + '</tr>'; }).join('');
        return '<table>' + head + (body ? '<tbody>' + body + '</tbody>' : '') + '</table>\n';
      });
      html = html.replace(/^(?!<\/|<(?:h[1-3]|ul|ol|li|table|blockquote|pre|hr)\b|\u0001)(\S.*)$/gm, '<p>$1</p>');
      html = html.replace(/\n+/g, '\n');
      for (var n = 0; n < 2; n++) html = html.replace(/[\u0001\u0002](\d+)[\u0001\u0002]/g, function(_, i) { return kept[+i]; });
      return html;
    }
`;

export const MARKDOWN_CSS = `
    .rendered-md { line-height: 1.6; word-break: break-word; }
    .rendered-md p { margin: 0 0 6px; }
    .rendered-md h1, .rendered-md h2, .rendered-md h3 { margin: 10px 0 4px; line-height: 1.3; }
    .rendered-md h1 { font-size: 1.3em; } .rendered-md h2 { font-size: 1.15em; } .rendered-md h3 { font-size: 1.05em; }
    .rendered-md ul, .rendered-md ol { margin: 0 0 6px 20px; }
    .rendered-md li { margin: 2px 0; }
    .rendered-md hr { border: none; border-top: 1px solid rgba(127,127,127,0.3); margin: 10px 0; }
    .rendered-md a { color: inherit; text-decoration: underline; text-underline-offset: 2px; text-decoration-color: rgba(127,127,127,0.7); }
    .rendered-md a:hover { text-decoration-color: currentColor; }
    .rendered-md code { background: rgba(127,127,127,0.15); padding: 1px 4px; border-radius: 4px; font-family: 'SF Mono', Monaco, Consolas, monospace; font-size: 0.9em; }
    .rendered-md pre { background: rgba(127,127,127,0.12); padding: 8px 10px; border-radius: 6px; overflow-x: auto; margin: 0 0 6px; font-size: 12px; white-space: pre; }
    .rendered-md pre code { background: none; padding: 0; }
    .rendered-md blockquote { border-left: 3px solid rgba(127,127,127,0.4); padding-left: 10px; margin: 0 0 6px; opacity: 0.85; }
    .rendered-md table { border-collapse: collapse; margin: 0 0 8px; font-size: 0.92em; display: block; overflow-x: auto; }
    .rendered-md th, .rendered-md td { border: 1px solid rgba(127,127,127,0.3); padding: 4px 8px; text-align: left; vertical-align: top; }
    .rendered-md th { background: rgba(127,127,127,0.1); font-weight: 600; }
`;
