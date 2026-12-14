// The social link's pages (social-link.ts): the grid a contributor (a
// freelancer setting up the founder's social accounts) works from, and the
// frame with the sign-up codes that refreshes itself. Few words, compact
// rows: one row per business, one column per network (on a phone each row
// becomes a block with a line per network). Per business the brand info to
// paste into a new profile: name, bio, website, sign-up email, logo. The
// secret pages' look (pages/mcp-secret.ts); its only script is a copy
// button (a nonce); forms post back here, in a new tab (the grid stays).
import { escapeHtml } from "../../../platform/types";
import { page } from "../../../mcp/pages/mcp-secret";

const e = escapeHtml;

export type CellState = "connected" | "connect" | "coming" | "elsewhere";
export interface GridCell {
  network: string;
  label: string;
  state: CellState;
  /** connected: the account (handle or name: the network's words) */
  who?: string;
  /** elsewhere: the same page on the site this network knows us by */
  href?: string;
}
export interface GridBusiness {
  id: string;
  slug: string;
  name: string;
  bio: string;
  website: string;
  signup: string;
  logo: string | null;
  cells: GridCell[];
}

const STYLE = `
  main { max-width: 1100px; }
  h2 { font-size: 17px; margin: 22px 0 6px; }
  .grid { border-collapse: collapse; font-size: 14px; width: 100%; }
  .grid th, .grid td { border-bottom: 1px solid var(--line); padding: 6px 8px; text-align: left; vertical-align: middle; white-space: nowrap; }
  .grid th { font-weight: 600; font-size: 13px; }
  .grid td form { margin: 0; }
  .grid button { padding: 4px 10px; font-size: 13px; }
  .ok { color: #2f7d32; }
  .dim { color: var(--muted); }
  .kv { display: grid; grid-template-columns: 8em 1fr auto; gap: 4px 8px; align-items: center; font-size: 14px; }
  .kv input { margin: 0; padding: 4px 8px; font-size: 14px; }
  .kv button { padding: 4px 10px; font-size: 13px; background: transparent; color: inherit; }
  .logo { width: 40px; height: 40px; border-radius: 6px; border: 1px solid var(--line); vertical-align: middle; }
  iframe { width: 100%; height: 132px; border: 1px solid var(--line); border-radius: 8px; }
  @media (max-width: 700px) {
    .grid thead { display: none; }
    .grid, .grid tbody, .grid tr, .grid td { display: block; width: 100%; }
    .grid tr { border: 1px solid var(--line); border-radius: 8px; margin: 0 0 10px; padding: 4px 0; }
    .grid td { display: flex; justify-content: space-between; gap: 8px; border: 0; padding: 4px 10px; }
    .grid td[data-n]::before { content: attr(data-n); color: var(--muted); }
    .grid td.biz { font-weight: 600; }
    .kv { grid-template-columns: 1fr auto; }
    .kv label { grid-column: 1 / -1; margin-top: 4px; }
  }`;

function cell(c: GridCell, companyId: string): string {
  const inner =
    c.state === "connected"
      ? `<span class="ok">✓ ${e(c.who || "connected")}</span>`
      : c.state === "coming"
        ? `<span class="dim">coming</span>`
        : c.state === "elsewhere"
          ? `<a href="${e(c.href || "#")}" target="_blank" rel="noopener">Connect ↗</a>`
          : `<form method="post" target="_blank"><input type="hidden" name="company" value="${e(companyId)}"><input type="hidden" name="network" value="${e(c.network)}"><button type="submit">Connect</button></form>`;
  return `<td data-n="${e(c.label)}">${inner}</td>`;
}

function info(b: GridBusiness): string {
  const row = (key: string, label: string, value: string) =>
    value ? `<label for="${key}">${e(label)}</label><input type="text" id="${key}" value="${e(value)}" readonly><button type="button" data-copy="${key}">Copy</button>` : "";
  const k = (what: string) => `${what}-${b.id.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40)}`;
  return `<h2 id="${e(b.slug)}">${b.logo ? `<img class="logo" src="${e(b.logo)}" alt=""> ` : ""}${e(b.name)}</h2>
<div class="kv">${row(k("name"), "Name", b.name)}${row(k("bio"), "Bio", b.bio)}${row(k("web"), "Website", b.website)}${row(k("mail"), "Sign-up email", b.signup)}${b.logo ? row(k("logo"), "Logo", b.logo) : ""}</div>`;
}

/** The grid: codes on top, then a row per business, then each one's brand info. */
export function socialLinkHTML(v: { businesses: GridBusiness[]; networks: { id: string; label: string }[]; daysLeft: number; codesSrc: string; nonce: string; error?: string }): string {
  const head = `<tr><th>Business</th>${v.networks.map((n) => `<th>${e(n.label)}</th>`).join("")}</tr>`;
  const rows = v.businesses.map((b) => `<tr><td class="biz"><a href="#${e(b.slug)}">${e(b.name)}</a></td>${b.cells.map((c) => cell(c, b.id)).join("")}</tr>`).join("\n");
  const script = `document.addEventListener("click",function(ev){var b=ev.target.closest&&ev.target.closest("button[data-copy]");if(!b)return;var i=document.getElementById(b.getAttribute("data-copy"));if(!i)return;i.select();var done=function(){b.textContent="Copied";setTimeout(function(){b.textContent="Copy"},1500)};if(navigator.clipboard){navigator.clipboard.writeText(i.value).then(done,function(){document.execCommand("copy");done()})}else{document.execCommand("copy");done()}});`;
  return page(
    "Connect social accounts",
    `<style>${STYLE}</style>
<h1>Social accounts</h1>
<p class="muted">Sign up with each business's sign-up email; its codes show here. Don't add your own phone number as a second factor. Connect opens the network in a new tab. Works ${v.daysLeft} more day${v.daysLeft === 1 ? "" : "s"}.</p>
${v.error ? `<div class="box">${e(v.error)}</div>` : ""}
<iframe src="${e(v.codesSrc)}" title="Sign-up codes"></iframe>
<div style="overflow-x:auto"><table class="grid"><thead>${head}</thead><tbody>
${rows}
</tbody></table></div>
${v.businesses.map(info).join("\n")}
<p class="can">This page only connects accounts. Give the passwords to the business owner, never to this page.</p>
<script nonce="${e(v.nonce)}">${script}</script>`
  );
}

/** The codes frame: refreshes itself every 15 seconds. */
export function codesHTML(v: { codes: { business: string; label: string; subject: string; code: string; minutesAgo: number }[] }): string {
  const list = v.codes.length
    ? v.codes
        .map(
          (c) =>
            `<div class="code"><b>${e(c.code)}</b> <span>${e(c.business)} · ${e(c.label)} · ${c.minutesAgo < 1 ? "now" : `${c.minutesAgo} min`}</span><div class="dim">${e(c.subject)}</div></div>`
        )
        .join("")
    : `<p class="dim">No codes yet. They show here within a minute of arriving.</p>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="15"><meta name="referrer" content="no-referrer"><title>Codes</title><style>
:root { --fg: #111; --muted: #666; --line: #ddd; } @media (prefers-color-scheme: dark) { :root { --fg: #e6e6e6; --muted: #999; --line: #333; } }
body { margin: 0; padding: 8px 10px; color: var(--fg); font: 14px/1.4 -apple-system, "Segoe UI", Helvetica, Arial, sans-serif; }
.code { padding: 4px 0; border-bottom: 1px solid var(--line); } .code b { font-family: ui-monospace, Menlo, monospace; font-size: 18px; letter-spacing: 1px; user-select: all; }
.dim { color: var(--muted); font-size: 12px; } p { margin: 4px 0; } h3 { font-size: 13px; margin: 0 0 4px; }
</style></head><body><h3>Sign-up codes (last 30 minutes)</h3>${list}</body></html>`;
}
