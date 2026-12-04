// The MCP consent page (/oauth/authorize, mcp-oauth.ts): an outside agent
// (Claude Code, claude.ai, ...) asks to use one of the founder's companies.
// Shown only to the signed-in owner; the founder picks the company and the
// preset: Read, or Build with the trial or a subscription (free: Read only,
// with the reason); no company is picked for them. No script; the form
// posts to /oauth/consent (same-origin only, see isCrossSiteWrite in
// worker.ts). Everything from the client (its name, where it sends people
// back) is escaped, and a name the app chose itself is marked as unchecked:
// what the founder can trust is where the access goes (the redirect host).

import { escapeHtml } from "../types";

const STYLE = `
  :root { --bg: #fff; --fg: #111; --muted: #666; --line: #ddd; --warn: #fff6e0; --warn-line: #f0c36d; }
  @media (prefers-color-scheme: dark) { :root { --bg: #121212; --fg: #e6e6e6; --muted: #999; --line: #333; --warn: #2a2414; --warn-line: #8a6d2b; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.5 -apple-system, "Segoe UI", Helvetica, Arial, sans-serif; }
  main { max-width: 480px; margin: 0 auto; padding: 40px 16px; }
  h1 { font-family: Georgia, "Times New Roman", serif; font-size: 24px; margin: 0 0 4px; word-break: break-word; }
  .muted { color: var(--muted); font-size: 14px; margin: 0 0 20px; word-break: break-all; }
  label.row { display: flex; gap: 8px; align-items: baseline; padding: 8px 0; border-top: 1px solid var(--line); cursor: pointer; }
  label.row:last-of-type { border-bottom: 1px solid var(--line); }
  fieldset { border: 0; padding: 0; margin: 0 0 20px; }
  legend { font-size: 13px; color: var(--muted); margin-bottom: 4px; }
  .can { font-size: 14px; margin: 0 0 20px; }
  .to { font-size: 15px; margin: 0 0 16px; word-break: break-all; }
  .to strong { font-size: 17px; }
  form:not(:has(input[name="company_id"]:checked)) button.primary { opacity: 0.4; cursor: not-allowed; }
  .muted-inline { color: var(--muted); font-size: 14px; }
  label.row.off { cursor: default; opacity: .6; }
  .actions { display: flex; gap: 8px; }
  button { font: inherit; font-size: 14px; padding: 8px 16px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: inherit; cursor: pointer; }
  button.primary { background: var(--fg); color: var(--bg); border-color: var(--fg); }
  .box { border: 1px solid var(--warn-line); background: var(--warn); border-radius: 8px; padding: 10px 12px; margin: 0 0 16px; font-size: 14px; }
  a { color: inherit; }`;

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer"><title>${escapeHtml(title)}</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>${STYLE}</style></head><body><main>${body}</main></body></html>`;
}

/** Headers of every page here: never framed, never cached. */
export const CONSENT_HEADERS = {
  "Content-Type": "text/html;charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer"
};

/** What the Read preset lets an agent do, in one line. */
export const READ_PRESET_LINE =
  "It can read documents, apps, logs, app databases, analytics, tasks, cards, repos and payments, and open your apps' pages. It can't change, send, deploy or delete anything.";
/** ... and Build. */
export const BUILD_PRESET_LINE =
  "Also upload files, deploy and put apps live, roll back, run app scripts and crons, commit to repos, delete into the trash, and add cards. It can't email, change domains or move live money; it uses secrets by name and never sees their values in answers.";

export interface ConsentView {
  clientName: string;
  /** Where the client sends the founder back (host, or the scheme of a native app) */
  redirectHost: string;
  /** The client's own address when it identified itself with a metadata document */
  verifiedHost?: string;
  /** It sends the founder back to claude.ai or claude.com */
  known?: boolean;
  /** It sends the founder back to a website (https, not this computer) */
  webRedirect?: boolean;
  companies: { id: string; name: string }[];
  /** Trial or paid: Build may be picked */
  buildAllowed?: boolean;
  /** The authorization request, signed (mcp-oauth.ts), as hidden fields */
  hidden: Record<string, string>;
  error?: string;
}

export function consentPageHTML(v: ConsentView): string {
  const name = escapeHtml(v.clientName);
  const hidden = Object.entries(v.hidden)
    .map(([k, val]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(val)}">`)
    .join("");
  const host = escapeHtml(v.redirectHost);
  const sub = v.known
    ? "Known app (Claude)"
    : v.verifiedHost
      ? `Name from ${escapeHtml(v.verifiedHost)}`
      : "Name chosen by the app, not checked";
  const head = `<h1>Connect ${name}</h1>
<p class="muted">${sub}</p>
<p class="to">Sends you back to <strong>${host}</strong></p>
${v.webRedirect && !v.known ? `<div class="box">Access goes to <strong>${host}</strong>. Only allow it if you just connected an app on that site.</div>` : ""}`;
  if (!v.companies.length) {
    return page(`Connect ${v.clientName}`, `${head}<div class="box">You have no company yet. <a href="/new">Create one</a>, then connect again.</div>`);
  }
  const companies = v.companies
    .map((c) => `<label class="row"><input type="radio" name="company_id" value="${escapeHtml(c.id)}" required> ${escapeHtml(c.name)}</label>`)
    .join("");
  return page(
    `Connect ${v.clientName}`,
    `${head}
${v.error ? `<div class="box">${escapeHtml(v.error)}</div>` : ""}
<form method="post" action="/oauth/consent">${hidden}
<fieldset><legend>Company</legend>${companies}</fieldset>
<fieldset><legend>Access</legend><label class="row"><input type="radio" name="preset" value="read" checked> <span><b>Read</b> <span class="muted-inline">${escapeHtml(READ_PRESET_LINE)}</span></span></label>
${
  v.buildAllowed
    ? `<label class="row"><input type="radio" name="preset" value="build"> <span><b>Build</b> <span class="muted-inline">${escapeHtml(BUILD_PRESET_LINE)}</span></span></label>`
    : `<label class="row off"><input type="radio" name="preset" value="build" disabled> <span><b>Build</b> <span class="muted-inline">Needs the trial or a subscription.</span></span></label>`
}</fieldset>
<div class="actions"><button type="submit" name="decision" value="allow" class="primary">Allow</button><button type="submit" name="decision" value="deny" formnovalidate>Cancel</button></div>
</form>`
  );
}

/** A request we can't send back to the client (unknown client, wrong
 *  address to return to): said here instead. */
export function oauthErrorPageHTML(message: string): string {
  return page("Can't connect", `<h1>Can't connect</h1><p class="muted">${escapeHtml(message)}</p><p class="can"><a href="/dashboard">Dashboard</a></p>`);
}
