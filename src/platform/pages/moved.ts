// The dashboard since the move (research/mcp-only.md, step 8): one screen
// at /dashboard and every /dashboard/<company>... page, for the signed-in
// founder. OpenPolsia moved to Claude, the Add to Claude button (the same
// link as the landing page, public/mcp.html), the connected agents with
// Revoke (POST /api/mcp/grants/:id/revoke, worker.ts), billing (Stripe's
// portal, /api/billing/portal), sign out, and the account's export and
// delete links (emailed: account-routes.ts). The return addresses of Stripe
// and Cloudflare that still land here get one line (NOTICES), from a fixed
// list: nothing from the URL is shown.
import { escapeHtml } from "../types";
import type { GrantListItem } from "../../mcp/mcp-oauth";
import { DEFAULT_BRAND, brandTemplate, brandText, type Brand } from "../brand";

export const ADD_TO_CLAUDE_URL =
  "https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Open%20Polsia&connectorUrl=https%3A%2F%2Fopenpolsia.com%2Fmcp";

/** One line for a return address that lands on the dashboard: [query
 *  parameter, value ("*": any), text]. The first that matches is shown. */
const NOTICES: [string, string, string][] = [
  ["billing", "success", "Subscribed. Thank you."],
  ["billing", "cancelled", "Checkout cancelled. Nothing was charged."],
  ["payments", "connected", "Stripe: live payments are set up."],
  ["payments", "client", "Stripe: these live payments are set up in your client's name, on the link we emailed them. Ask Claude to send it again (setupPayments for)."],
  ["payments", "error","Stripe's verification didn't open. Ask Claude to run setupPayments again."],
  ["domain_cf", "expired", "That Cloudflare link expired. Ask Claude for a new one."],
  ["domain_cf", "*", "Connect with Cloudflare didn't finish. Ask Claude for a new link."]
];

export function movedNotice(params: URLSearchParams): string | null {
  for (const [key, value, text] of NOTICES) {
    const v = params.get(key);
    if (v !== null && (value === "*" || v === value)) return text;
  }
  return null;
}

const LOGO = `<svg aria-hidden="true" viewBox="0 0 100 100" fill="none" stroke="currentColor" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"><path d="M62 10 H22 Q10 10 10 22 V78 Q10 90 22 90 H78 Q90 90 90 78 V38"/><path d="M76 10 H90 V24"/><circle cx="37" cy="45" r="7" fill="currentColor" stroke="none"/><circle cx="63" cy="45" r="7" fill="currentColor" stroke="none"/><path d="M36 64 Q50 74 64 64"/></svg>`;

function agentRows(grants: GrantListItem[]): string {
  if (!grants.length) return `<li class="none">None yet.</li>`;
  return grants
    .map(
      (g) =>
        `<li><span class="name">${escapeHtml(g.client)}</span><span class="meta">${
          g.lastUsedAt ? `used ${escapeHtml(g.lastUsedAt.slice(0, 10))}` : "not used yet"
        }</span><button type="button" data-grant="${escapeHtml(g.id)}" onclick="revoke(this)">Revoke</button></li>`
    )
    .join("");
}

/** brand: the host's (brand.ts); only the page's own text is in it, the
 *  founder's name and agents are shown as they are. */
/** "New terms from 1 Feb 2027. Read · OK": a notice about new terms went
 *  out to this founder and they haven't OK'd it (terms-versions.ts
 *  pendingTerms). url: a path on the site or an https link, else /terms. */
export function termsLine(t: { id: string; effectiveAt: string; url: string | null }): string {
  const d = new Date(t.effectiveAt);
  const date = Number.isFinite(d.getTime()) ? `${d.getUTCDate()} ${d.toLocaleString("en-GB", { month: "short", timeZone: "UTC" })} ${d.getUTCFullYear()}` : "";
  const href = t.url && (/^\/(?!\/)[A-Za-z0-9/_.#-]*$/.test(t.url) || /^https:\/\/[^\s"'<>]+$/.test(t.url)) ? t.url : "/terms";
  return `<p class="terms" id="terms">New terms${date ? ` from ${escapeHtml(date)}` : ""}. <a href="${escapeHtml(href)}" target="_blank" rel="noopener">Read</a> <button type="button" data-version="${escapeHtml(t.id)}" onclick="acceptTerms(this)">OK</button></p>`;
}

export function movedPageHTML(i: { user: string; grants: GrantListItem[]; notice?: string | null; brand?: Brand; terms?: { id: string; effectiveAt: string; url: string | null } | null }): string {
  const brand = i.brand || DEFAULT_BRAND;
  const t = brandTemplate(brand);
  return t`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex, nofollow" />
  <title>OpenPolsia moved to Claude</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
  <style>
    :root {
      --paper: #f7f5ef; --ink: #14130f; --muted: #6b6a62; --forest: #2f5d46; --line: rgba(20, 19, 15, 0.12);
      --sans: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif;
      --serif: Georgia, 'Times New Roman', serif;
    }
    @media (prefers-color-scheme: dark) {
      :root { --paper: #10120f; --ink: #ecebe5; --muted: #9a9a92; --forest: #8fc3a5; --line: rgba(236, 235, 229, 0.14); }
    }
    * { margin: 0; padding: 0; box-sizing: border-box; }
    html, body { background: var(--paper); color: var(--ink); }
    body { font-family: var(--serif); min-height: 100vh; display: flex; flex-direction: column; }
    a { color: inherit; }
    .wrap { width: 100%; max-width: 760px; margin: 0 auto; padding: 0 28px; }
    nav { display: flex; justify-content: space-between; align-items: center; padding-top: 28px; gap: 16px; }
    .brand { display: flex; align-items: center; gap: 10px; font-size: 22px; font-weight: 700; text-decoration: none; letter-spacing: -0.3px; }
    .brand svg { width: 26px; height: 26px; }
    .who { font-family: var(--sans); font-size: 14px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    main.wrap { flex: 1; padding-top: clamp(72px, 14vh, 140px); padding-bottom: 40px; }
    h1 { font-size: clamp(36px, 5vw, 56px); line-height: 1.1; letter-spacing: -1.2px; font-weight: 700; }
    h1 em { font-style: italic; color: var(--forest); }
    .notice { font-family: var(--sans); font-size: 15px; margin-top: 20px; color: var(--forest); }
    .terms { font-family: var(--sans); font-size: 15px; margin-top: 20px; display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
    .act { display: flex; align-items: center; gap: 18px; flex-wrap: wrap; margin-top: 36px; }
    .cta { display: inline-flex; align-items: center; gap: 10px; font-family: var(--sans); font-size: 18px; font-weight: 600; color: var(--paper); background: var(--ink); border-radius: 999px; padding: 16px 30px; text-decoration: none; }
    .cta svg { width: 18px; height: 18px; }
    .hint { font-family: var(--sans); font-size: 14px; color: var(--muted); }
    h2 { font-family: var(--sans); font-size: 13px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); margin: 64px 0 8px; }
    ul { list-style: none; font-family: var(--sans); font-size: 15px; }
    li { display: flex; align-items: center; gap: 12px; padding: 10px 0; border-top: 1px solid var(--line); }
    li .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    li .meta, li.none { color: var(--muted); font-size: 14px; white-space: nowrap; }
    button { font: inherit; font-size: 14px; color: var(--ink); background: none; border: 1px solid var(--line); border-radius: 999px; padding: 4px 12px; cursor: pointer; }
    button:disabled { opacity: 0.5; cursor: default; }
    footer { font-family: var(--sans); font-size: 14px; color: var(--muted); display: flex; gap: 22px; flex-wrap: wrap; padding: 28px 0 32px; }
    footer a { color: var(--muted); text-underline-offset: 2px; cursor: pointer; }
  </style>
</head>
<body>
  <div class="wrap">
    <nav>
      <a class="brand" href="/">${LOGO}Open Polsia</a>
      <span class="who">${escapeHtml(i.user)}</span>
    </nav>
  </div>
  <main class="wrap">
    <h1>OpenPolsia moved to <em>Claude</em></h1>${i.notice ? `
    <p class="notice">${escapeHtml(i.notice)}</p>` : ""}${i.terms ? `
    ${termsLine(i.terms)}` : ""}
    <div class="act">
      <a class="cta" href="${escapeHtml(brandText(ADD_TO_CLAUDE_URL, brand))}" target="_blank" rel="noopener"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>Add to Claude</a>
      <span class="hint">Then ask Claude in a chat or in the Code tab.</span>
    </div>
    <h2>Connected agents</h2>
    <ul id="agents">${agentRows(i.grants)}</ul>
  </main>
  <div class="wrap">
    <footer>
      <a id="billing" onclick="billing(this)">Billing</a>
      <a onclick="signOut()">Sign out</a>
      <a onclick="account(this, '/api/account/export', 'Export emailed')">Export data</a>
      <a onclick="account(this, '/api/account/delete-link', 'Delete link emailed')">Delete account</a>
      <a href="/pricing">Pricing</a>
      <a href="/docs">Docs</a>
      <a href="/security">Security</a>
      <a href="/status">Status</a>
      <a href="/privacy">Privacy</a>
      <a href="/terms">Terms</a>
      <a href="https://github.com/janwilmake/openpolsia">Source</a>
    </footer>
  </div>
  <script>
    function revoke(btn) {
      var id = btn.getAttribute('data-grant');
      if (!id || !confirm('Revoke this agent? It stops working at once.')) return;
      btn.disabled = true;
      fetch('/api/mcp/grants/' + encodeURIComponent(id) + '/revoke', { method: 'POST', credentials: 'include' })
        .then(function(r) { if (r.ok) location.reload(); else btn.disabled = false; })
        .catch(function() { btn.disabled = false; });
    }
    function billing(a) {
      a.textContent = 'Opening billing…';
      fetch('/api/billing/portal', { method: 'POST', credentials: 'include' })
        .then(function(r) { return r.json(); })
        .then(function(d) { if (d && d.url) location.href = d.url; else a.textContent = 'Billing'; })
        .catch(function() { a.textContent = 'Billing'; });
    }
    function acceptTerms(btn) {
      btn.disabled = true;
      fetch('/api/terms/accept', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ version: btn.getAttribute('data-version') }) })
        .then(function(r) { if (r.ok) document.getElementById('terms').remove(); else btn.disabled = false; })
        .catch(function() { btn.disabled = false; });
    }
    function account(a, path, done) {
      if (a.getAttribute('data-busy')) return;
      a.setAttribute('data-busy', '1');
      a.textContent = '…';
      fetch(path, { method: 'POST', credentials: 'include' })
        .then(function(r) { return r.json(); })
        .then(function(d) { a.textContent = d && d.ok ? done : (d && d.error) || 'Try again'; })
        .catch(function() { a.textContent = 'Try again'; a.removeAttribute('data-busy'); });
    }
    function signOut() {
      fetch('/api/auth/sign-out', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: '{}' })
        .then(function() { location.href = '/'; });
    }
  </script>
</body>
</html>`;
}
