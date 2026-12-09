// The MCP consent page (/oauth/authorize, mcp-oauth.ts): an outside agent
// (Claude Code, claude.ai, ...) asks to use the founder's companies. Shown
// only to the signed-in founder, who just allows it or not: no company is
// picked here (each MCP session works on one, see mcp-account.ts). There is
// one access level (full, decision of 6 December 2026), said in one line.
// A founder with no company yet also gets "Your first company" in the same
// form (onboarding.ts): optional, stored only when they click Allow.
// The confirm pages of deleteCompany, of a live Stripe request and of an app's live Stripe rule
// (stripe-approval-link.ts) are here too. No script; the form
// posts to /oauth/consent (same-origin only, see isCrossSiteWrite in
// worker.ts). Everything from the client (its name, where it sends people
// back) is escaped, and a name the app chose itself is marked as unchecked:
// what the founder can trust is where the access goes (the redirect host).

import { escapeHtml } from "../../platform/types";
import { DEFAULT_BRAND, brandText, type Brand } from "../../platform/brand";
import { ONBOARDING_TEXT_MAX, type OnboardingInput } from "../../platform/onboarding";

const STYLE = `
  :root { --bg: #fff; --fg: #111; --muted: #666; --line: #ddd; --warn: #fff6e0; --warn-line: #f0c36d; }
  @media (prefers-color-scheme: dark) { :root { --bg: #121212; --fg: #e6e6e6; --muted: #999; --line: #333; --warn: #2a2414; --warn-line: #8a6d2b; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.5 -apple-system, "Segoe UI", Helvetica, Arial, sans-serif; }
  main { max-width: 480px; margin: 0 auto; padding: 40px 16px; }
  h1 { font-family: Georgia, "Times New Roman", serif; font-size: 24px; margin: 0 0 4px; word-break: break-word; }
  .muted { color: var(--muted); font-size: 14px; margin: 0 0 20px; word-break: break-all; }
  .can { font-size: 14px; margin: 0 0 20px; }
  .can ul { margin: 8px 0 10px; padding-left: 18px; }
  .can li { margin: 3px 0; }
  .can .note { color: var(--muted); }
  .to { font-size: 15px; margin: 0 0 16px; word-break: break-all; }
  .to strong { font-size: 17px; }
  ul.gone { font-size: 14px; margin: 0 0 16px; padding-left: 20px; }
  .actions { display: flex; gap: 8px; }
  .agree { color: var(--muted); font-size: 13px; margin: 12px 0 0; }
  button { font: inherit; font-size: 14px; padding: 8px 16px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: inherit; cursor: pointer; }
  button.primary { background: var(--fg); color: var(--bg); border-color: var(--fg); }
  label.type { display: block; font-size: 14px; margin: 0 0 12px; word-break: break-word; }
  label.type input { display: block; width: 100%; margin-top: 4px; font: inherit; padding: 8px 10px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: inherit; }
  .wrong { color: #c0392b; font-size: 14px; margin: 0 0 12px; }
  .box { border: 1px solid var(--warn-line); background: var(--warn); border-radius: 8px; padding: 10px 12px; margin: 0 0 16px; font-size: 14px; }
  a { color: inherit; }
  fieldset.start { border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px 12px; margin: 0 0 20px; }
  fieldset.start legend { font-size: 14px; font-weight: 600; padding: 0 4px; }
  .seg { position: relative; display: flex; flex-wrap: wrap; gap: 6px; }
  .seg > input[type=radio] { position: absolute; opacity: 0; width: 1px; height: 1px; }
  .seg > label.opt { font-size: 14px; padding: 5px 10px; border: 1px solid var(--line); border-radius: 999px; cursor: pointer; }
  .seg > input:checked + label.opt { background: var(--fg); color: var(--bg); border-color: var(--fg); }
  .seg > input:focus-visible + label.opt { outline: 2px solid var(--warn-line); outline-offset: 2px; }
  .seg > label.line { flex-basis: 100%; font-size: 14px; margin-top: 6px; }
  .seg > input.text { flex-basis: 100%; font: inherit; font-size: 15px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: inherit; }
  .seg .l-surprise, .seg .l-existing { display: none; }
  #ob-surprise:checked ~ label.line .l-idea, #ob-existing:checked ~ label.line .l-idea { display: none; }
  #ob-surprise:checked ~ label.line .l-surprise, #ob-existing:checked ~ label.line .l-existing { display: inline; }
  fieldset.start .note { color: var(--muted); font-size: 13px; margin: 8px 0 0; }
  .stack { display: flex; flex-direction: column; gap: 8px; margin: 0 0 16px; }
  main > h1 + form, main > h1 + .box { margin-top: 20px; }
  .stack button { width: 100%; padding: 10px 16px; }
  .stack input { font: inherit; padding: 9px 10px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: inherit; }`;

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

/** What a connected agent can do, as a short list. */
export const ACCESS_INTRO = "For all your companies, it can:";
export const ACCESS_ITEMS = [
  "Start companies and switch between them",
  "Build, deploy and run websites and apps, with databases and scheduled jobs",
  "Read and send email from your company's address",
  "Take payments with Stripe, and refund them",
  "Put your sites and email on your own domain",
  "Keep documents, files and Git repos",
  "Store keys your apps use, without seeing them",
  "Show your numbers and what waits for your approval"
];
export const ACCESS_NOTE = "Live payments and refunds wait for your approval. Paying OpenPolsia, changing your plan and deleting a company always take your click.";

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
  /** A user with no company yet: the first company, asked in the same form
   *  (onboarding.ts), with what it had (after an error, or a stored choice) */
  onboarding?: OnboardingInput | null;
}

/** The first company, for a founder with no company yet: three choices and
 *  one line, optional (left empty: skipped). No script: the line's caption
 *  follows the choice in CSS. */
function onboardingHTML(o: OnboardingInput | null): string {
  const method = o?.method ?? "idea";
  const opt = (value: string, label: string) =>
    `<input type="radio" name="onboarding" value="${value}" id="ob-${value}"${method === value ? " checked" : ""}><label class="opt" for="ob-${value}">${label}</label>`;
  return `<fieldset class="start"><legend>Your first company</legend><div class="seg">
${opt("idea", "New company")}${opt("surprise", "Surprise me")}${opt("existing", "I already run a business")}
<label class="line" for="ob-text"><span class="l-idea">Your idea, in one line</span><span class="l-surprise">A page about you (optional)</span><span class="l-existing">Your business and its website</span></label>
<input class="text" id="ob-text" name="onboarding_text" maxlength="${ONBOARDING_TEXT_MAX}" autocomplete="off" value="${escapeHtml(o?.text ?? "")}">
</div><p class="note">Optional. Your agent starts with it: a live website with a sign-up form.</p></fieldset>`;
}

/** brand: the host's (brand.ts): only the fixed text is in it; the
 *  request (hidden fields, the client, where it goes back) never changes. */
export function consentPageHTML(v: ConsentView, brand: Brand = DEFAULT_BRAND): string {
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
${v.onboarding !== undefined ? onboardingHTML(v.onboarding) : ""}
<div class="can"><p>${escapeHtml(ACCESS_INTRO)}</p><ul>${ACCESS_ITEMS.map((i) => `<li>${escapeHtml(i)}</li>`).join("")}</ul><p class="note">${escapeHtml(brandText(ACCESS_NOTE, brand))}</p></div>
<div class="actions"><button type="submit" name="decision" value="allow" class="primary">Allow</button><button type="submit" name="decision" value="deny">Cancel</button></div>
<p class="agree">${CONSENT_AGREE_HTML}</p>
</form>`
  );
}

/** Under the consent form's buttons: the terms' own conditions (terms:
 *  18 or older; research/promises-check.md). Relative links: the page is
 *  on the brand's own site. */
export const CONSENT_AGREE_HTML = 'By allowing, you agree to the <a href="/terms" target="_blank" rel="noopener">Terms</a> and the <a href="/privacy" target="_blank" rel="noopener">Privacy policy</a>, and confirm you are 18 or older.';

/** deleteCompany's confirm page (mcp-account.ts): the signed-in founder
 *  clicks "Delete <name>" (a POST to the same address). */
export function deleteConfirmPageHTML(companyName: string, action: string, wrongName = false, brand: Brand = DEFAULT_BRAND): string {
  const name = escapeHtml(companyName);
  return page(
    `Delete ${companyName}`,
    `<h1>Delete ${name}?</h1>
<p class="muted">Your agent asked to delete this company.</p>
<ul class="gone"><li>Its documents, emails, tasks, chat, apps and their data, repos, files and secrets</li><li>Its website and app addresses, own domains and email domain</li><li>Its Stripe connection on ${escapeHtml(brand.name)}</li></ul>
<div class="box">This can't be undone.</div>
<form method="post" action="${escapeHtml(action)}">
<label class="type">Type <strong>${name}</strong> to confirm<input name="confirm" required autocomplete="off" spellcheck="false" maxlength="200"></label>
${wrongName ? `<p class="wrong">That isn't the company's name. Nothing was deleted.</p>` : ""}
<div class="actions"><button type="submit" class="primary">Delete ${name}</button></div>
</form>
<p class="can"><a href="/dashboard">Keep it</a></p>`
  );
}

/** The connection-token link (mcp-account.ts): what it makes, and the
 *  Create button (a POST to the same address). */
export function tokenConfirmPageHTML(label: string, action: string, brand: Brand = DEFAULT_BRAND): string {
  const name = escapeHtml(label);
  return page(
    `Connection token for ${label}`,
    `<h1>A connection token for ${name}?</h1>
<p class="muted">Your agent asked for a token that apps without sign-in (a fixed header) use to reach your ${escapeHtml(brand.name)} account.</p>
<ul class="gone"><li>It can do everything a connected AI can, for all your companies</li><li>It works one year, or until you revoke it (listConnections, revokeConnection)</li><li>It is shown once: copy it into the app right away</li></ul>
<form method="post" action="${escapeHtml(action)}"><div class="actions"><button type="submit" class="primary">Create token</button></div></form>
<p class="can"><a href="/dashboard">Cancel</a></p>`
  );
}

/** The token, shown once, with what to put where. */
export function tokenShownPageHTML(label: string, token: string, mcpUrl: string): string {
  return page(
    `Token for ${label}`,
    `<h1>Your token for ${escapeHtml(label)}</h1>
<p class="muted">Copy it now: it isn't shown again.</p>
<div class="box"><strong>Server URL</strong><br><code>${escapeHtml(mcpUrl)}</code></div>
<div class="box"><strong>Header</strong><br><code>Authorization: Bearer ${escapeHtml(token)}</code></div>
<p class="muted">Keep it secret, like a password. To stop it, ask your agent to revoke the "${escapeHtml(label)} (token)" connection.</p>
<p class="can"><a href="/dashboard">Done</a></p>`
  );
}

/** The account deletion link (account.ts): what goes, what blocks it,
 *  and (nothing blocking) the email address to type and Delete. */
export function accountDeletePageHTML(v: { email: string; companies: string[]; teams: string[]; blockers: string[]; notices: string[]; action: string; wrongEmail?: boolean; brand?: Brand }): string {
  const brand = v.brand || DEFAULT_BRAND;
  const li = (l: string[]) => l.map((x) => `<li>${escapeHtml(x)}</li>`).join("");
  const goes = [
    v.companies.length ? `${v.companies.length === 1 ? "Your company" : `Your ${v.companies.length} companies`} and everything in them: ${v.companies.join(", ")}` : "",
    v.teams.length ? `Your place in ${v.teams.join(", ")}` : "",
    `Your ${brand.name} sign-in and connected agents`
  ].filter(Boolean);
  const blocked = v.blockers.length > 0;
  return page(
    "Delete your account",
    `<h1>Delete your account?</h1>
<p class="muted">${escapeHtml(v.email)}</p>
<ul class="gone">${li(goes)}</ul>
${blocked ? `<div class="box"><strong>Not yet:</strong><ul class="gone">${li(v.blockers)}</ul></div>` : ""}
${v.notices.length ? `<ul class="gone">${li(v.notices)}</ul>` : ""}
${
  blocked
    ? `<p class="can">Fix these, then open this link again.</p>`
    : `<div class="box">This can't be undone. Invoices are kept 7 years, as the law requires.</div>
<form method="post" action="${escapeHtml(v.action)}">
<label class="type">Type your email address to confirm<input name="confirm" type="email" required autocomplete="off" spellcheck="false" maxlength="320"></label>
${v.wrongEmail ? `<p class="wrong">That isn't your email address. Nothing was deleted.</p>` : ""}
<div class="actions"><button type="submit" class="primary">Delete my account</button></div>
</form>`
}
<p class="can"><a href="/dashboard">Keep it</a></p>`
  );
}

/** A plain message page of the delete link (done, used, expired, ...). */
export function deleteMessagePageHTML(title: string, message: string): string {
  return page(title, `<h1>${escapeHtml(title)}</h1><p class="muted">${escapeHtml(message)}</p><p class="can"><a href="/dashboard">Dashboard</a></p>`);
}

/** The claim page of an agent trial (mcp-trial.ts): the signed-in founder
 *  keeps the company an agent started, with one click (a POST to the same
 *  address). */
export function claimPageHTML(v: { companyName: string; email: string; action: string; made?: { documents: number; apps: number } | null }, brand: Brand = DEFAULT_BRAND): string {
  const name = escapeHtml(v.companyName);
  const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  const made = v.made ? `${count(v.made.documents, "document")} and ${count(v.made.apps, "app")} (previews)` : "its documents and app previews";
  return page(
    `Keep ${v.companyName}`,
    `<h1>Keep ${name}?</h1>
<p class="muted">An AI agent started this company on a ${escapeHtml(brand.name)} trial, without you. It moves to your account, ${escapeHtml(v.email)}, with ${escapeHtml(made)}.</p>
<div class="box">Only keep it if you asked an agent to start it. Everything in it was written by that agent: read it before you rely on it. The agent's trial key stops; you connect your agent again with sign-in.</div>
<form method="post" action="${escapeHtml(v.action)}">
<div class="actions"><button type="submit" class="primary">Keep ${name}</button></div>
</form>
<p class="can">Not yours? Close this page: unclaimed trials are deleted.</p>`
  );
}

/** The invite and transfer pages (mcp-members.ts): a title, a line, a few
 *  points, a warning, and a button that posts to the same address (with
 *  hidden fields; also: a second button in the same form). */
export function teamPageHTML(v: {
  title: string;
  line: string;
  points?: string[];
  box?: string;
  button?: { label: string; action: string; intent?: string; fields?: Record<string, string>; also?: { label: string; intent: string } | { label: string; intent: string }[] };
}): string {
  const intent = (i?: string) => (i ? ` name="intent" value="${escapeHtml(i)}"` : "");
  const b = v.button;
  const also = b?.also ? (Array.isArray(b.also) ? b.also : [b.also]) : [];
  return page(
    v.title,
    `<h1>${escapeHtml(v.title)}</h1>
<p class="muted">${escapeHtml(v.line)}</p>
${v.points?.length ? `<ul class="gone">${v.points.map((p) => `<li>${escapeHtml(p)}</li>`).join("")}</ul>` : ""}
${v.box ? `<div class="box">${escapeHtml(v.box)}</div>` : ""}
${
  b
    ? `<form method="post" action="${escapeHtml(b.action)}">${Object.entries(b.fields || {})
        .map(([k, val]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(val)}">`)
        .join("")}<div class="actions"><button type="submit" class="primary"${intent(b.intent)}>${escapeHtml(b.label)}</button>${also
        .map((a) => `<button type="submit"${intent(a.intent)}>${escapeHtml(a.label)}</button>`)
        .join("")}</div></form>`
    : ""
}`
  );
}

/** The sign-in page (/sign-in, sign-in.ts): Google, Microsoft (when on),
 *  or an emailed link. Two same-origin forms (worker.ts isCrossSiteWrite),
 *  each carrying where to go after (next, already checked). No script. */
export function signInPageHTML(v: { action: string; next: string; microsoft: boolean; error?: string; email?: string; signedInAs?: string }): string {
  const next = `<input type="hidden" name="next" value="${escapeHtml(v.next)}">`;
  return page(
    "Sign in",
    `<h1>Sign in</h1>
${v.signedInAs ? `<p class="muted">You're signed in as ${escapeHtml(v.signedInAs)}.</p>` : ""}${v.error ? `<div class="box">${escapeHtml(v.error)}</div>` : ""}
<form method="post" action="${escapeHtml(v.action)}">${next}<div class="stack"><button type="submit" class="primary" name="via" value="google">Continue with Google</button>${
      v.microsoft ? '<button type="submit" name="via" value="microsoft">Continue with Microsoft</button>' : ""
    }</div></form>
<form method="post" action="${escapeHtml(v.action)}">${next}<div class="stack"><input type="email" name="email" required maxlength="254" autocomplete="email" placeholder="you@example.com" aria-label="Email" value="${escapeHtml(
      v.email ?? ""
    )}"><button type="submit" name="via" value="email">Email me a link</button></div></form>`
  );
}

/** A plain message page of the claim link (kept, used, ended, ...). */
export function claimMessagePageHTML(title: string, message: string): string {
  return page(title, `<h1>${escapeHtml(title)}</h1><p class="muted">${escapeHtml(message)}</p>`);
}

/** What a live Stripe request's confirm page shows (stripe-approval-link.ts). */
export interface LiveApprovalView {
  companyName: string;
  /** "POST /v1/refunds" (with its query string, if any) */
  request: string;
  /** Amounts with their currency ("€5.00"), when the request names one */
  amounts: string[];
  /** Stripe ids the request names (customer, charge, payment, ...) */
  ids: string[];
  /** What it does, in plain lines (describeHeld: a refund's payment, each parameter) */
  what: string[];
}

/** The confirm page of a live Stripe request: exactly what is sent, then
 *  Confirm or Reject (a POST to the same address, decision=...). */
export function liveApprovalPageHTML(v: LiveApprovalView, action: string): string {
  const row = (k: string, val: string) => `<li><strong>${escapeHtml(k)}:</strong> ${escapeHtml(val)}</li>`;
  return page(
    "Approve a live Stripe request",
    `<h1>Send this to your live Stripe account?</h1>
<p class="muted">Your agent asked for it, for ${escapeHtml(v.companyName)}. It moves real money or changes what customers pay.</p>
<ul class="gone">${row("Request", v.request)}${v.amounts.length ? row("Amount", v.amounts.join(", ")) : ""}${v.ids.length ? row("Ids", v.ids.join(", ")) : ""}</ul>
<p class="can">What it does:</p>
<ul class="gone">${v.what.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul>
<div class="box">Confirm sends it to Stripe once.</div>
<form method="post" action="${escapeHtml(action)}">
<div class="actions"><button type="submit" name="decision" value="approve" class="primary">Confirm</button><button type="submit" name="decision" value="reject">Reject</button></div>
</form>`
  );
}

/** The page frame, for confirm pages built elsewhere (ads-approval.ts). */
export const consentPage = (title: string, body: string) => page(title, body);

/** What an app rule's confirm page shows (stripe-approval-link.ts). */
export interface AppRuleApprovalView {
  companyName: string;
  app: string;
  /** What it permits, in plain words ("refund any payment") */
  allows: string;
  /** The kind's own name (method, path and what it does) */
  kind: string;
  /** The request that asked, when there was one */
  example: string[];
}

/** The confirm page of a rule that lets an app send a kind of live Stripe
 *  request: which app, which kind, live, from now on until revoked. */
export function appRuleApprovalPageHTML(v: AppRuleApprovalView, action: string): string {
  const row = (k: string, val: string) => `<li><strong>${escapeHtml(k)}:</strong> ${escapeHtml(val)}</li>`;
  return page(
    "Allow a live Stripe rule",
    `<h1>Let ${escapeHtml(v.app)} ${escapeHtml(v.allows)}?</h1>
<p class="muted">Your agent asked for it, for ${escapeHtml(v.companyName)}.</p>
<ul class="gone">${row("App", v.app)}${row("It may", `${v.allows}, in live mode (real money), for every customer`)}${row("Kind", v.kind)}${row("How long", "From now on, also in new versions of the app, until you revoke it")}</ul>
${v.example.length ? `<p class="can">The request that asked:</p>\n<ul class="gone">${v.example.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul>` : ""}
<div class="box">Allow lets every request of this kind from ${escapeHtml(v.app)} go to your live Stripe account without asking you again.</div>
<form method="post" action="${escapeHtml(action)}">
<div class="actions"><button type="submit" name="decision" value="approve" class="primary">Allow</button><button type="submit" name="decision" value="reject">Refuse</button></div>
</form>`
  );
}

/** What a wallet raise's confirm page shows (wallet-tools.ts). */
export interface WalletConfirmView {
  title: string;
  lines: string[];
  /** The confirm button's text */
  confirm: string;
}

/** The confirm page of a wallet raise (a company's wallet cap, the
 *  auto-recharge monthly maximum): Confirm or Keep it (a POST to the same
 *  address, decision=...). */
export function walletConfirmPageHTML(v: WalletConfirmView, action: string): string {
  return page(
    v.title,
    `<h1>${escapeHtml(v.title)}</h1>
${v.lines.map((l) => `<p class="muted">${escapeHtml(l)}</p>`).join("\n")}
<form method="post" action="${escapeHtml(action)}">
<div class="actions"><button type="submit" name="decision" value="confirm" class="primary">${escapeHtml(v.confirm)}</button><button type="submit" name="decision" value="reject">Keep it</button></div>
</form>`
  );
}

/** A request we can't send back to the client (unknown client, wrong
 *  address to return to): said here instead. */
export function oauthErrorPageHTML(message: string): string {
  return page("Can't connect", `<h1>Can't connect</h1><p class="muted">${escapeHtml(message)}</p><p class="can"><a href="/dashboard">Dashboard</a></p>`);
}
