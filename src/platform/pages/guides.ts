// The guides: one short page per AI client (/claude, /claude-code,
// /chatgpt, /cursor, /codex, /gemini, /vscode, and /agents listing them)
// and the comparisons (/vs/polsia, /vs/diy). People search "<product> for
// <client>", so each client gets its own page: what it does there, how to
// add it, the first prompt, what works there.
//
// Written naming OpenPolsia and openpolsia.com, like the pages in public/:
// the worker serves them through brandText, so firmkit.cc shows Firmkit.
// The connector URL carries ?ref=<client> (mcp-oauth.ts refOf), so
// connections are counted per page. Client steps checked on each client's
// own docs on 6 Dec 2026.

const ONE_LINER = "The company MCP: your AI starts and runs a company with you.";
const MCP_URL = "https://openpolsia.com/mcp";
const urlFor = (ref: string) => `${MCP_URL}?ref=${ref}`;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** A block to copy: a command or a config file */
const code = (text: string) => `<div class="code"><pre>${esc(text)}</pre><button type="button" class="copy">Copy</button></div>`;

const MARK =
  '<svg aria-hidden="true" viewBox="0 0 100 100" fill="none" stroke="currentColor" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"><path d="M62 10 H22 Q10 10 10 22 V78 Q10 90 22 90 H78 Q90 90 90 78 V38"/><path d="M76 10 H90 V24"/><circle cx="37" cy="45" r="7" fill="currentColor" stroke="none"/><circle cx="63" cy="45" r="7" fill="currentColor" stroke="none"/><path d="M36 64 Q50 74 64 64"/></svg>';

const GH_ICON =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg>';

const CSS = `
:root{--paper:#f7f5ef;--ink:#14130f;--muted:#6b6a62;--forest:#2f5d46;--leaf:rgba(47,93,70,.08);--rule:rgba(20,19,15,.14);--code:rgba(20,19,15,.05);--sans:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;--serif:Georgia,'Times New Roman',serif;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
@media (prefers-color-scheme:dark){:root{--paper:#10120f;--ink:#ecebe5;--muted:#9a9a92;--forest:#8fc3a5;--leaf:rgba(143,195,165,.08);--rule:rgba(236,235,229,.16);--code:rgba(236,235,229,.06)}}
*{margin:0;padding:0;box-sizing:border-box}
html,body{background:var(--paper);color:var(--ink)}
body{font-family:var(--sans);min-height:100vh;display:flex;flex-direction:column}
a{color:inherit;text-underline-offset:3px}
.wrap{width:100%;max-width:1040px;margin:0 auto;padding:0 28px}
nav{display:flex;justify-content:space-between;align-items:center;padding-top:28px}
.brand{display:flex;align-items:center;gap:10px;font-family:var(--serif);font-size:22px;font-weight:700;text-decoration:none;letter-spacing:-.3px}
.brand svg{width:26px;height:26px}
.links{display:flex;align-items:center;gap:24px;font-size:15px}
.links a{text-decoration:none;color:var(--muted);white-space:nowrap}
.links a:hover{color:var(--ink)}
.links a.gh{display:inline-flex;align-items:center;gap:7px;font-size:13px;line-height:1;padding:6px 11px;border:1px solid var(--rule);border-radius:999px}
.gh svg{width:15px;height:15px;fill:currentColor}
.gh-stars{min-width:5ch;padding-left:8px;border-left:1px solid var(--rule);font-variant-numeric:tabular-nums;visibility:hidden}
main.wrap{flex:1;max-width:760px;padding-top:clamp(40px,7vh,72px);padding-bottom:48px}
h1,h2{font-family:var(--serif);font-weight:700}
h1{font-size:clamp(32px,4.2vw,46px);line-height:1.1;letter-spacing:-1px}
.sub{font-family:var(--serif);font-size:19px;line-height:1.5;color:var(--muted);margin-top:14px}
h2{font-size:21px;letter-spacing:-.2px;margin:36px 0 10px}
p,li,td,th{font-size:16px;line-height:1.6}
p{margin-bottom:10px}
ol,ul{padding-left:22px;margin-bottom:10px}
li{margin-bottom:6px}
p a,li a,td a{color:var(--forest)}
code{font-family:var(--mono);font-size:.88em;background:var(--code);padding:1px 5px;border-radius:4px}
.code{position:relative;margin:8px 0 14px}
pre{font-family:var(--mono);font-size:14px;line-height:1.55;background:var(--code);border:1px solid var(--rule);border-radius:8px;padding:12px 70px 12px 14px;white-space:pre-wrap;overflow-wrap:anywhere}
.copy{position:absolute;top:8px;right:8px;font:600 12px var(--sans);color:var(--muted);background:var(--paper);border:1px solid var(--rule);border-radius:999px;padding:4px 10px;cursor:pointer}
.copy:hover{color:var(--ink)}
.prompt{font-family:var(--serif);font-size:18px;border-left:3px solid var(--forest);background:var(--leaf);padding:10px 14px;border-radius:0 8px 8px 0;margin:8px 0 14px}
.cta{display:inline-block;margin:6px 0 14px;font-size:14px;font-weight:600;text-decoration:none;color:var(--paper);background:var(--ink);border-radius:999px;padding:9px 16px}
table{width:100%;border-collapse:collapse;margin:8px 0 14px}
th,td{text-align:left;vertical-align:top;padding:8px 12px 8px 0;border-bottom:1px solid var(--rule)}
th{font-weight:600}
.rows td:first-child{white-space:nowrap;font-weight:600}
.muted,.note{color:var(--muted)}
.note{font-size:13px;margin-top:24px}
footer{font-size:13px;color:var(--muted);display:flex;gap:22px;flex-wrap:wrap;padding:28px 0 32px}
footer a{color:var(--muted);text-underline-offset:2px}
@media (max-width:640px){.links{gap:18px}.gh-word{display:none}.rows td:first-child{white-space:normal}}
@media (max-width:420px){.brand{font-size:19px;gap:8px;white-space:nowrap}.brand svg{width:22px;height:22px}.links{gap:14px;font-size:14px}.links a.hide-s{display:none}}
`;

const SCRIPT = `
document.querySelectorAll(".copy").forEach(function (b) {
  b.addEventListener("click", function () {
    navigator.clipboard.writeText(b.previousElementSibling.textContent).then(function () {
      b.textContent = "Copied";
      setTimeout(function () { b.textContent = "Copy"; }, 1500);
    });
  });
});
fetch("/api/github-stars").then(function (r) { return r.json(); }).then(function (d) {
  var el = document.getElementById("gh-stars");
  if (typeof d.stars !== "number") { el.remove(); return; }
  el.textContent = "\\u2605 " + (d.stars > 999 ? (d.stars / 1000).toFixed(1).replace(/\\.0$/, "") + "k" : d.stars);
  el.style.visibility = "visible";
}).catch(function () { var el = document.getElementById("gh-stars"); if (el) el.remove(); });
`;

function page(o: { title: string; description: string; h1: string; body: string }): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${o.title}</title>
  <meta name="description" content="${o.description}" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
  <style>${CSS}</style>
</head>
<body>
  <div class="wrap">
    <nav>
      <a class="brand" href="/">${MARK}Open Polsia</a>
      <div class="links">
        <a class="hide-s" href="/agents">Agents</a>
        <a class="hide-s" href="/pricing">Pricing</a>
        <a href="/docs">Docs</a>
        <a class="gh" href="https://github.com/janwilmake/openpolsia" target="_blank" rel="noopener" aria-label="Open Polsia on GitHub">${GH_ICON}<span class="gh-word">GitHub</span><span class="gh-stars" id="gh-stars">&#9733;</span></a>
      </div>
    </nav>
  </div>
  <main class="wrap">
    <h1>${o.h1}</h1>
    <p class="sub">${ONE_LINER}</p>
${o.body}
  </main>
  <div class="wrap">
    <footer>
      <a href="/agents">Agents</a>
      <a href="/vs/polsia">vs Polsia</a>
      <a href="/vs/diy">vs DIY</a>
      <a href="/pricing">Pricing</a>
      <a href="/docs">Docs</a>
      <a href="/terms">Terms</a>
      <a href="/privacy">Privacy</a>
      <a href="https://github.com/janwilmake/openpolsia">GitHub</a>
    </footer>
  </div>
  <script>${SCRIPT}</script>
</body>
</html>`;
}

const FIRST_PROMPT = "Start a company for my idea: [your idea]. Put a landing page live.";

/** What every client page ends with */
const signIn = "Sign in with Google and allow the connection. One connection reaches all your companies.";
const others = `<p class="muted">Other clients: <a href="/agents">all agents</a>. Every tool: <a href="/docs">docs</a>.</p>`;

export interface ClientGuide {
  path: string;
  ref: string;
  name: string;
  title: string;
  description: string;
  /** One line for the /agents list */
  line: string;
  body: string;
}

export const CLIENT_GUIDES: ClientGuide[] = [
  {
    path: "/claude",
    ref: "claude",
    name: "Claude",
    title: "OpenPolsia for Claude: the company MCP connector",
    description: `Add OpenPolsia to Claude (web, desktop, mobile) as a custom connector. ${ONE_LINER}`,
    line: "Web, desktop and mobile, as a custom connector. Views for the overview and approvals.",
    body: `
    <p>In Claude, OpenPolsia gives Claude your company: website, apps, email, your own domain and Stripe.</p>
    <h2>Add it</h2>
    <a class="cta" href="https://claude.ai/customize/connectors?modal=add-custom-connector&amp;connectorName=Open%20Polsia&amp;connectorUrl=https%3A%2F%2Fopenpolsia.com%2Fmcp%3Fref%3Dclaude" target="_blank" rel="noopener">Add to Claude</a>
    <ol>
      <li><strong>Customize → Connectors</strong>, then <strong>+ Add → Add custom connector</strong>.</li>
      <li>Paste the URL, then <strong>Continue</strong> and <strong>Add</strong>.</li>
      <li><strong>Connect</strong>. ${signIn}</li>
    </ol>
    ${code(urlFor("claude"))}
    <p class="muted">Team and Enterprise: an Owner adds it under <strong>Organization settings → Connectors</strong>; members then <strong>Connect</strong> it under Customize → Connectors. The Free plan allows one custom connector.</p>
    <p>In a chat: <strong>+ → Connectors</strong>, turn OpenPolsia on.</p>
    <h2>First prompt</h2>
    <p class="prompt">${FIRST_PROMPT}</p>
    <h2>What works here</h2>
    <ul>
      <li>Every tool, in chats and in the Claude app's Code tab.</li>
      <li>Views (MCP Apps): the company overview, the approvals waiting for you, and a drop zone to upload files and folders.</li>
      <li>The six skills: start a business, launch, grow, answer email, weekly review, routines.</li>
      <li>Claude routines can start on company events, such as a sale or a new email.</li>
    </ul>
    ${others}`
  },
  {
    path: "/claude-code",
    ref: "claude-code",
    name: "Claude Code",
    title: "OpenPolsia for Claude Code: MCP server and plugin",
    description: `Add OpenPolsia to Claude Code with one command, or as a plugin with six skills. ${ONE_LINER}`,
    line: "One command, or the plugin with the six skills in the / menu.",
    body: `
    <p>In Claude Code, OpenPolsia puts what Claude builds in your folder live, on your company's hosting, domain, email and Stripe.</p>
    <h2>Add it: the plugin</h2>
    <p>The connector and the six skills. In Claude Code:</p>
    ${code("/plugin marketplace add firmkit-ai/firmkit-agent\n/plugin install firmkit@firmkit")}
    <p>Then run <code>/mcp</code>, pick the server and sign in. ${signIn}</p>
    <h2>Or: the connector only</h2>
    ${code(`claude mcp add --transport http --scope user OpenPolsia "${urlFor("claude-code")}"`)}
    <p>Then <code>/mcp</code> in Claude Code, pick OpenPolsia and sign in. <code>--scope user</code> makes it work in every project.</p>
    <h2>First prompt</h2>
    <p class="prompt">Put this folder live as my company's website and give me the preview link.</p>
    <p class="muted">No company yet? ${FIRST_PROMPT}</p>
    <h2>What works here</h2>
    <ul>
      <li>Every tool. Claude uploads and deploys straight from your folder, reads the logs and tests the app.</li>
      <li>Skills in the <code>/</code> menu (with the plugin: <code>/firmkit:start-my-business</code> and five more).</li>
      <li>No views: the overview and approvals come as text.</li>
    </ul>
    ${others}`
  },
  {
    path: "/chatgpt",
    ref: "chatgpt",
    name: "ChatGPT",
    title: "OpenPolsia for ChatGPT: add the company MCP",
    description: `Add OpenPolsia to ChatGPT as a custom MCP server. ${ONE_LINER}`,
    line: "A custom MCP server on chatgpt.com. No payments or billing tools.",
    body: `
    <p>In ChatGPT, OpenPolsia gives ChatGPT your company: website, apps, email and your own domain.</p>
    <h2>Add it</h2>
    <ol>
      <li>Open <a href="https://chatgpt.com/plugins" target="_blank" rel="noopener">chatgpt.com/plugins</a>, then <strong>+ → Add custom MCP server</strong>.</li>
      <li>Name: OpenPolsia. Server URL: the one below. Authentication: <strong>OAuth</strong>.</li>
      <li><strong>I understand and want to continue</strong>, then <strong>Create as a plugin</strong>. Install it. ${signIn}</li>
    </ol>
    ${code(urlFor("chatgpt"))}
    <p class="muted">ChatGPT on the web. In a workspace, an admin must allow creating plugins with MCPs.</p>
    <p>In a chat: type <code>@</code> and pick OpenPolsia.</p>
    <h2>First prompt</h2>
    <p class="prompt">@OpenPolsia ${FIRST_PROMPT.replace(/^S/, "s")}</p>
    <h2>What works here</h2>
    <ul>
      <li>Websites and apps, files, Git repos, email, domains, analytics, approvals.</li>
      <li>Not in ChatGPT: <code>stripeRead</code>, <code>stripeWrite</code> and <code>billing</code>. Manage payments and your plan at <a href="/">openpolsia.com</a> (plans on the <a href="/pricing">pricing page</a>), or from Claude.</li>
    </ul>
    ${others}`
  },
  {
    path: "/cursor",
    ref: "cursor",
    name: "Cursor",
    title: "OpenPolsia for Cursor: MCP server setup",
    description: `Add OpenPolsia to Cursor (now Grok Build) in mcp.json. ${ONE_LINER}`,
    line: "Cursor, now Grok Build: one entry in mcp.json.",
    body: `
    <p>In Cursor (now Grok Build), OpenPolsia puts what you build live: hosting, a database, your own domain, email and Stripe.</p>
    <h2>Add it</h2>
    <p>In <code>~/.cursor/mcp.json</code> (every project) or <code>.cursor/mcp.json</code> (this project):</p>
    ${code(`{\n  "mcpServers": {\n    "OpenPolsia": {\n      "url": "${urlFor("cursor")}"\n    }\n  }\n}`)}
    <p>OpenPolsia then shows on the <strong>Customize</strong> page, where you turn it on. ${signIn}</p>
    <h2>First prompt</h2>
    <p class="prompt">Put this project live as my company's website and test it.</p>
    <p class="muted">No company yet? ${FIRST_PROMPT}</p>
    <h2>What works here</h2>
    <ul>
      <li>Every tool. The agent deploys from your project, reads the logs and tests the app.</li>
      <li>Views (MCP Apps): the overview, approvals and the upload drop zone.</li>
    </ul>
    ${others}`
  },
  {
    path: "/codex",
    ref: "codex",
    name: "Codex",
    title: "OpenPolsia for Codex: MCP server setup",
    description: `Add OpenPolsia to Codex (CLI, IDE extension, ChatGPT desktop app). ${ONE_LINER}`,
    line: "Two commands; the CLI, the IDE extension and the ChatGPT desktop app share it.",
    body: `
    <p>In Codex, OpenPolsia puts what Codex builds live, on your company's hosting, domain, email and Stripe.</p>
    <h2>Add it</h2>
    ${code(`codex mcp add OpenPolsia --url "${urlFor("codex")}"\ncodex mcp login OpenPolsia`)}
    <p>${signIn}</p>
    <p class="muted">Or in <code>~/.codex/config.toml</code>. The Codex CLI, the IDE extension and the ChatGPT desktop app share this file; in the extension and the app, choose <strong>Authenticate</strong>.</p>
    ${code(`[mcp_servers.OpenPolsia]\nurl = "${urlFor("codex")}"`)}
    <h2>First prompt</h2>
    <p class="prompt">Put this folder live as my company's website and give me the preview link.</p>
    <p class="muted">No company yet? ${FIRST_PROMPT}</p>
    <h2>What works here</h2>
    <ul>
      <li>Every tool. Codex deploys from your folder, reads the logs and tests the app.</li>
      <li>The overview and approvals also come as text, so they work without views.</li>
    </ul>
    ${others}`
  },
  {
    path: "/gemini",
    ref: "gemini",
    name: "Gemini CLI",
    title: "OpenPolsia for Gemini CLI: extension and MCP server",
    description: `Add OpenPolsia to Gemini CLI as an extension with six skills, or as an MCP server. ${ONE_LINER}`,
    line: "The extension, with the six skills; Antigravity CLI imports it.",
    body: `
    <p>In Gemini CLI, OpenPolsia puts what Gemini builds live, on your company's hosting, domain, email and Stripe.</p>
    <h2>Add it: the extension</h2>
    <p>The connector and the six skills:</p>
    ${code("gemini extensions install https://github.com/firmkit-ai/firmkit-agent")}
    <p>Restart Gemini CLI, then sign in:</p>
    ${code("/mcp auth firmkit")}
    <p>${signIn}</p>
    <h2>Or: the connector only</h2>
    ${code(`gemini mcp add --transport http OpenPolsia "${urlFor("gemini")}"`)}
    <p>Then <code>/mcp auth OpenPolsia</code> in Gemini CLI.</p>
    <p class="muted">Gemini CLI was replaced by Antigravity CLI on 18 June 2026 for unpaid and Google One accounts. Installed the extension already? <code>agy plugin import gemini</code> brings it over.</p>
    <h2>First prompt</h2>
    <p class="prompt">${FIRST_PROMPT}</p>
    <h2>What works here</h2>
    <ul>
      <li>Every tool. Gemini deploys from your folder, reads the logs and tests the app.</li>
      <li>The overview and approvals also come as text, so they work without views.</li>
    </ul>
    ${others}`
  },
  {
    path: "/vscode",
    ref: "vscode",
    name: "VS Code",
    title: "OpenPolsia for VS Code: MCP server setup",
    description: `Add OpenPolsia to VS Code and GitHub Copilot as an MCP server. ${ONE_LINER}`,
    line: "One command, or .vscode/mcp.json, for Copilot's agent.",
    body: `
    <p>In VS Code, OpenPolsia gives Copilot's agent your company: hosting, a database, your own domain, email and Stripe.</p>
    <h2>Add it</h2>
    ${code(`code --add-mcp '{"name":"OpenPolsia","type":"http","url":"${urlFor("vscode")}"}'`)}
    <p class="muted">Or in <code>.vscode/mcp.json</code> for one project. Or Command Palette: <strong>MCP: Add Server → HTTP</strong>, and paste the URL.</p>
    ${code(`{\n  "servers": {\n    "OpenPolsia": {\n      "type": "http",\n      "url": "${urlFor("vscode")}"\n    }\n  }\n}`)}
    <p>Start the server and allow the sign-in when VS Code asks. ${signIn}</p>
    <h2>First prompt</h2>
    <p class="prompt">Put this project live as my company's website and test it.</p>
    <p class="muted">No company yet? ${FIRST_PROMPT}</p>
    <h2>What works here</h2>
    <ul>
      <li>Every tool, in Copilot Chat's agent.</li>
      <li>Views (MCP Apps) are experimental in VS Code: turn on <code>chat.mcp.apps.enabled</code>. Without them, the overview and approvals come as text.</li>
    </ul>
    ${others}`
  }
];

const agentsPage = page({
  title: "OpenPolsia in your AI: Claude, ChatGPT, Cursor, Codex, Gemini, VS Code",
  description: `How to add OpenPolsia to Claude, Claude Code, ChatGPT, Cursor, Codex, Gemini CLI and VS Code. ${ONE_LINER}`,
  h1: "Add OpenPolsia to your AI",
  body: `
    <table class="rows">
${CLIENT_GUIDES.map((g) => `      <tr><td><a href="${g.path}">${g.name}</a></td><td>${g.line}</td></tr>`).join("\n")}
    </table>
    <p>Any other MCP client: Streamable HTTP with OAuth, at</p>
    ${code(MCP_URL)}
    <h2>Compare</h2>
    <ul>
      <li><a href="/vs/polsia">OpenPolsia vs Polsia</a></li>
      <li><a href="/vs/diy">OpenPolsia vs doing it yourself</a></li>
    </ul>`
});

// Polsia's facts: polsia.com and its terms (polsia.com/terms), read
// 6 Dec 2026. Name used only to say what we compare with (nominative), no
// logo; facts with their source, no price we couldn't find on their site.
const vsPolsia = page({
  title: "OpenPolsia vs Polsia: the open-source Polsia alternative",
  description: `OpenPolsia is the open-source Polsia alternative: your own AI runs the company with you. ${ONE_LINER}`,
  h1: "OpenPolsia vs Polsia",
  body: `
    <p>Polsia is an AI that runs your company for you. OpenPolsia is the open-source alternative (<a href="https://github.com/janwilmake/openpolsia">AGPL-3.0, on GitHub</a>): your own AI (Claude, ChatGPT, Cursor and more) runs it with you.</p>
    <table>
      <tr><th></th><th>Polsia</th><th>OpenPolsia</th></tr>
      <tr><td><strong>Who does the work</strong></td><td>Polsia's own AI, also on schedules (ads, outbound email)</td><td>Your own AI assistant, when you ask, or your Claude routines on company events. We run no AI</td></tr>
      <tr><td><strong>Start</strong></td><td>Free to start, no card</td><td>Free plan; Company plan US$50 per company per month (<a href="/pricing">pricing</a>)</td></tr>
      <tr><td><strong>Fee on sales</strong></td><td>3% of customer payments, plus Stripe's fees</td><td>By monthly revenue: 20% of the first €100, 10% up to €1,000, 7.5% up to €10,000, 5% above. Stripe's fees included</td></tr>
      <tr><td><strong>Payouts</strong></td><td>To a Stripe Connect Express account, after a 31-day settlement period</td><td>Each company has its own Stripe account in your name; Stripe pays out to your bank</td></tr>
      <tr><td><strong>Ads</strong></td><td>Runs ads from a shared account; 20% fee on ad spend</td><td>No ads</td></tr>
      <tr><td><strong>Website</strong></td><td>yourcompany.polsia.app</td><td>name.openpolsia.app, or your own domain</td></tr>
      <tr><td><strong>Your input</strong></td><td>Licensed to Polsia, also to train and improve its AI models</td><td>Yours. Your assistant's provider's terms apply to your chats</td></tr>
      <tr><td><strong>Live money</strong></td><td>Within the budgets and permissions you set</td><td>Every live Stripe write waits for your click</td></tr>
    </table>
    <h2>Which one</h2>
    <ul>
      <li><strong>Polsia</strong> if you want an AI that works on the company without you, ads included.</li>
      <li><strong>OpenPolsia</strong> if you already use Claude, ChatGPT or Cursor and want to drive, with code you can read.</li>
    </ul>
    <p class="note">Polsia's side is from <a href="https://polsia.com">polsia.com</a> and its <a href="https://polsia.com/terms">terms</a>, read on 6 December 2026; check them for changes. Polsia is a trademark of Polsia, Inc. OpenPolsia is not affiliated with Polsia, Inc.</p>`
});

const vsDiy = page({
  title: "OpenPolsia vs doing it yourself: hosting, domain, email, Stripe, analytics",
  description: `Hosting, a database, a domain, email, Stripe and analytics, stitched by hand, or one connector. ${ONE_LINER}`,
  h1: "OpenPolsia vs doing it yourself",
  body: `
    <p>Doing it yourself: an account, keys and a bill for each service, then wiring them together. With OpenPolsia: one connector, one sign-in.</p>
    <table>
      <tr><th></th><th>Yourself</th><th>OpenPolsia</th></tr>
      <tr><td><strong>Hosting</strong></td><td>Pick a host, set up deploys</td><td>Preview, test, live, rollback</td></tr>
      <tr><td><strong>Database</strong></td><td>A database service, connection strings, backups</td><td>Each app has its own, with restore (Company plan)</td></tr>
      <tr><td><strong>Domain</strong></td><td>DNS records and SSL by hand</td><td>Connect with Cloudflare or a few records; free SSL (Company plan)</td></tr>
      <tr><td><strong>Email</strong></td><td>A mail provider, SPF, DKIM and DMARC records, an inbox</td><td>name@openpolsia.app from day one; your own domain on the Company plan</td></tr>
      <tr><td><strong>Payments</strong></td><td>A Stripe account, keys and webhooks in your app</td><td>A Stripe account per company, test mode, live writes wait for your click</td></tr>
      <tr><td><strong>Analytics</strong></td><td>A script, often a cookie banner</td><td>Cookie-free visitor stats, sign-ups and revenue</td></tr>
      <tr><td><strong>Secrets</strong></td><td>Keys in each host's settings</td><td>By a one-time link, never in the chat</td></tr>
      <tr><td><strong>Your AI</strong></td><td>Needs each service's CLI, keys or connector</td><td>One connector for all of it</td></tr>
      <tr><td><strong>Cost</strong></td><td>Each service's own plan</td><td>Free, or US$50 per company per month, plus a fee on sales (<a href="/pricing">pricing</a>)</td></tr>
    </table>
    <h2>Do it yourself when</h2>
    <ul>
      <li>you need a stack or provider of your own choosing;</li>
      <li>you outgrow the limits: 10 apps, 20 emails a day per company;</li>
      <li>you want no fee on your sales.</li>
    </ul>
    <p>Otherwise: <a href="/agents">add OpenPolsia to your AI</a>.</p>`
});

/** Path → page, served through brandText like the pages in public/ */
export const GUIDE_PAGES: Record<string, string> = {
  "/agents": agentsPage,
  ...Object.fromEntries(CLIENT_GUIDES.map((g) => [g.path, page({ title: g.title, description: g.description, h1: `OpenPolsia for ${g.name}`, body: g.body })])),
  "/vs/polsia": vsPolsia,
  "/vs/diy": vsDiy
};
