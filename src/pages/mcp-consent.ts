// The MCP consent page (/oauth/authorize, mcp-oauth.ts): an outside agent
// (Claude Code, claude.ai, ...) asks to use the founder's companies. Shown
// only to the signed-in founder, who just allows it or not: no company is
// picked here (each MCP session works on one, see mcp-account.ts). There is
// one access level (full, decision of 6 December 2026), said in one line.
// The confirm page of deleteCompany is here too. No script; the form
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
  .can { font-size: 14px; margin: 0 0 20px; }
  .to { font-size: 15px; margin: 0 0 16px; word-break: break-all; }
  .to strong { font-size: 17px; }
  ul.gone { font-size: 14px; margin: 0 0 16px; padding-left: 20px; }
  .actions { display: flex; gap: 8px; }
  button { font: inherit; font-size: 14px; padding: 8px 16px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: inherit; cursor: pointer; }
  button.primary { background: var(--fg); color: var(--bg); border-color: var(--fg); }
  label.type { display: block; font-size: 14px; margin: 0 0 12px; word-break: break-word; }
  label.type input { display: block; width: 100%; margin-top: 4px; font: inherit; padding: 8px 10px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: inherit; }
  .wrong { color: #c0392b; font-size: 14px; margin: 0 0 12px; }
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

/** What a connected agent can do, in one line. */
export const ACCESS_LINE =
  "It works on all your companies, one at a time, and can do what you did on the dashboard: new companies, documents, apps and deploys, repos, email from the company's address, secrets, domains, company settings, your connected agents, the cards in Needs you, and live Stripe payments with real money. Paying OpenPolsia, changing your plan and deleting a company take your click on a link. It can't start tasks for the company AI.";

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
  return page(
    `Connect ${v.clientName}`,
    `${head}
${v.error ? `<div class="box">${escapeHtml(v.error)}</div>` : ""}
<form method="post" action="/oauth/consent">${hidden}
<p class="can">${escapeHtml(ACCESS_LINE)}</p>
<div class="actions"><button type="submit" name="decision" value="allow" class="primary">Allow</button><button type="submit" name="decision" value="deny">Cancel</button></div>
</form>`
  );
}

/** deleteCompany's confirm page (mcp-account.ts): the signed-in founder
 *  clicks "Delete <name>" (a POST to the same address). */
export function deleteConfirmPageHTML(companyName: string, action: string, wrongName = false): string {
  const name = escapeHtml(companyName);
  return page(
    `Delete ${companyName}`,
    `<h1>Delete ${name}?</h1>
<p class="muted">Your agent asked to delete this company.</p>
<ul class="gone"><li>Its documents, emails, tasks, chat, apps and their data, repos, files and secrets</li><li>Its website and app addresses, own domains and email domain</li><li>Its Stripe connection on OpenPolsia</li></ul>
<div class="box">This can't be undone.</div>
<form method="post" action="${escapeHtml(action)}">
<label class="type">Type <strong>${name}</strong> to confirm<input name="confirm" required autocomplete="off" spellcheck="false" maxlength="200"></label>
${wrongName ? `<p class="wrong">That isn't the company's name. Nothing was deleted.</p>` : ""}
<div class="actions"><button type="submit" class="primary">Delete ${name}</button></div>
</form>
<p class="can"><a href="/dashboard">Keep it</a></p>`
  );
}

/** A plain message page of the delete link (done, used, expired, ...). */
export function deleteMessagePageHTML(title: string, message: string): string {
  return page(title, `<h1>${escapeHtml(title)}</h1><p class="muted">${escapeHtml(message)}</p><p class="can"><a href="/dashboard">Dashboard</a></p>`);
}

/** A request we can't send back to the client (unknown client, wrong
 *  address to return to): said here instead. */
export function oauthErrorPageHTML(message: string): string {
  return page("Can't connect", `<h1>Can't connect</h1><p class="muted">${escapeHtml(message)}</p><p class="can"><a href="/dashboard">Dashboard</a></p>`);
}
