// The look of the confirm pages, and those that have no file of their own:
// the confirm pages of a live Stripe
// request and of an app's live Stripe rule (stripe-approval-link.ts), the
// sign-in page, the invite pages. No script (an approval page without a
// passkey check gets the passkey's, by nonce: stepup.ts withPageScript). The consent page itself
// (/oauth/authorize) is in connect-pages.ts.

import { escapeHtml } from "../../platform/types";
import { DEFAULT_BRAND, brandText, type Brand } from "../../platform/brand";
import { MARK } from "../../platform/pages/site-kit";
import { LANG_MENU_CSS, fill, langHref, langMenu, langTag, stringsOf, type Lang } from "../../platform/strings";
import { AGREED_FIELD, SIGN_IN_CHOICES_CSS, signInChoices } from "../../platform/pages/sign-in-choices";
import { PICTURE_IMG_SRC } from "../../platform/picture";

export { AGREED } from "../../platform/pages/sign-in-choices";

const STYLE = `
  :root { --bg: #fff; --fg: #111; --muted: #666; --line: #ddd; --warn: #fff6e0; --warn-line: #f0c36d; }
  @media (prefers-color-scheme: dark) { :root { --bg: #121212; --fg: #e6e6e6; --muted: #999; --line: #333; --warn: #2a2414; --warn-line: #8a6d2b; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.5 -apple-system, "Segoe UI", Helvetica, Arial, sans-serif; }
  main { max-width: 480px; margin: 0 auto; padding: 40px 16px; }
  h1 { font-family: Georgia, "Times New Roman", serif; font-size: 24px; margin: 0 0 4px; word-break: break-word; }
  .muted { color: var(--muted); font-size: 14px; margin: 0 0 20px; overflow-wrap: anywhere; }
  .can { font-size: 14px; margin: 0 0 20px; }
  ul.gone { font-size: 14px; margin: 0 0 16px; padding-left: 20px; }
  .actions { display: flex; gap: 8px; }
  button { font: inherit; font-size: 14px; padding: 8px 16px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: inherit; cursor: pointer; }
  button.primary { background: var(--fg); color: var(--bg); border-color: var(--fg); }
  label.type { display: block; font-size: 14px; margin: 0 0 12px; word-break: break-word; }
  label.type input { display: block; width: 100%; margin-top: 4px; font: inherit; padding: 8px 10px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: inherit; }
  .wrong { color: #c0392b; font-size: 14px; margin: 0 0 12px; }
  .box { border: 1px solid var(--warn-line); background: var(--warn); border-radius: 8px; padding: 10px 12px; margin: 0 0 16px; font-size: 14px; }
  a { color: inherit; }
  .agree { color: var(--muted); font-size: 13px; margin: 14px 0 0; }
  label.tick { display: flex; gap: 8px; align-items: flex-start; font-size: 14px; margin: 0 0 4px; overflow-wrap: anywhere; }
  label.tick input { margin: 4px 0 0; flex: none; }
  label.tick small { color: var(--muted); }
  form.confirm-ai { margin: 0 0 20px; font-size: 14px; }
  form.confirm-ai label.tick { margin: 0 0 10px; }
  form.confirm-ai .hint { margin: 14px 0; }
  label.tick + .muted { margin: 0 0 16px 21px; font-size: 13px; }
  details.more { margin-top: 10px; font-size: 14px; }
  details.more summary { width: max-content; padding: 6px 0; cursor: pointer; color: var(--muted); text-decoration: underline; text-underline-offset: 4px; list-style: none; }
  details.more summary::-webkit-details-marker { display: none; }
  details.more .actions { flex-wrap: wrap; margin-top: 6px; }
  .stack { display: flex; flex-direction: column; gap: 8px; margin: 0 0 16px; }
  main > h1 + form, main > h1 + .box { margin-top: 20px; }
  .stack button { width: 100%; padding: 10px 16px; }
  .stack input { font: inherit; padding: 9px 10px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: inherit; }`;

function page(title: string, body: string, lang = "en", top = ""): string {
  return `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer"><title>${escapeHtml(title)}</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>${STYLE}</style></head><body>${top}<main>${body}</main></body></html>`;
}

/** Headers of every page here: never framed, never cached. */
export const CONSENT_HEADERS = {
  "Content-Type": "text/html;charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; ${PICTURE_IMG_SRC}; media-src 'self'; frame-ancestors 'none'; base-uri 'none'`,
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer"
};

/** The connection-token link (mcp-account.ts): what it makes, and the
 *  Create button (a POST to the same address). */
export function tokenConfirmPageHTML(label: string, action: string, brand: Brand = DEFAULT_BRAND): string {
  const name = escapeHtml(label);
  return page(
    `Connection token for ${label}`,
    `<h1>A connection token for ${name}?</h1>
<p class="muted">Your agent asked for a token that apps without sign-in (a fixed header) use to reach your ${escapeHtml(brand.name)} account.</p>
<ul class="gone"><li>It can do everything a connected AI can, for all your companies</li><li>It works one year, or until you revoke it (listConnections, account disconnect)</li><li>It is shown once: copy it into the app right away</li></ul>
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
export function deleteMessagePageHTML(title: string, message: string, back: { href: string; label: string } = { href: "/dashboard", label: "Dashboard" }): string {
  return page(title, `<h1>${escapeHtml(title)}</h1><p class="muted">${escapeHtml(message)}</p><p class="can"><a href="${escapeHtml(back.href)}">${escapeHtml(back.label)}</a></p>`);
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
 *  hidden fields; tick: a box above it, unticked, and what comes of it;
 *  also: more buttons in the same form; other: folded away under this
 *  word, as on the sign-in page). agree: the line about the
 *  terms under the button, HTML (agreeHTML), and AGREED in the form. */
export function teamPageHTML(v: {
  /** The html lang of its texts; none: English */
  lang?: string;
  title: string;
  line: string;
  /** Someone's own words, under the line */
  quote?: string;
  points?: string[];
  box?: string;
  agree?: string;
  button?: { label: string; action: string; intent?: string; tick?: { name: string; label: string; note?: string }; fields?: Record<string, string>; also?: { label: string; intent: string } | { label: string; intent: string }[]; other?: string };
  /** Where to go on, under it all: a page here */
  link?: { label: string; href: string };
}): string {
  const intent = (i?: string) => (i ? ` name="intent" value="${escapeHtml(i)}"` : "");
  const b = v.button;
  const also = b?.also ? (Array.isArray(b.also) ? b.also : [b.also]) : [];
  return page(
    v.title,
    `<h1>${escapeHtml(v.title)}</h1>
<p class="muted">${escapeHtml(v.line)}</p>
${v.quote ? `<p style="margin:18px 0;padding:2px 0 2px 14px;border-left:3px solid #2f5d46;font-size:18px;overflow-wrap:anywhere">${escapeHtml(v.quote)}</p>` : ""}
${v.points?.length ? `<ul class="gone">${v.points.map((p) => `<li>${escapeHtml(p)}</li>`).join("")}</ul>` : ""}
${v.box ? `<div class="box">${escapeHtml(v.box)}</div>` : ""}
${
  b
    ? `<form method="post" action="${escapeHtml(b.action)}">${Object.entries(b.fields || {})
        .map(([k, val]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(val)}">`)
        .join("")}${v.agree ? AGREED_FIELD : ""}${
        b.tick ? `<label class="tick"><input type="checkbox" name="${escapeHtml(b.tick.name)}" value="1"><span>${escapeHtml(b.tick.label)}</span></label><p class="muted">${escapeHtml(b.tick.note ?? "")}</p>` : ""
      }<div class="actions"><button type="submit" class="primary"${intent(b.intent)}>${escapeHtml(b.label)}</button>${b.other && also.length ? `</div><details class="more"><summary>${escapeHtml(b.other)}</summary><div class="actions">` : ""}${also
        .map((a) => `<button type="submit"${intent(a.intent)}>${escapeHtml(a.label)}</button>`)
        .join("")}</div>${b.other && also.length ? "</details>" : ""}</form>`
    : ""
}${b && v.agree ? `<p class="agree">${v.agree}</p>` : ""}${v.link ? `<p><a href="${escapeHtml(v.link.href)}">${escapeHtml(v.link.label)}</a></p>` : ""}`,
    v.lang
  );
}

/** The password field of a store reviewer's account (platform/review-login.ts) */
export function reviewPasswordPageHTML(v: { action: string; next: string; email: string; error?: string; agree: string }): string {
  return page(
    "Sign in with a password",
    `<h1>Sign in with a password</h1>
<p class="muted">For app store reviewers: ${escapeHtml(v.email)}</p>
${v.error ? `<div class="box" role="alert">${escapeHtml(v.error)}</div>` : ""}
<form method="post" action="${escapeHtml(v.action)}"><input type="hidden" name="next" value="${escapeHtml(v.next)}">${AGREED_FIELD}
<input type="text" name="email" value="${escapeHtml(v.email)}" autocomplete="username" readonly hidden>
<p><input type="password" name="password" required autofocus autocomplete="current-password" aria-label="Password" placeholder="Password" style="width:100%;padding:11px 12px;font:inherit;border:1px solid #8886;border-radius:8px;background:transparent;color:inherit"></p>
<div class="actions"><button type="submit" class="primary" name="via" value="review">Sign in</button></div></form>
<p class="agree">${v.agree}</p>`
  );
}

// The sign-in page's own look: the dashboard's paper, ink and forest
// (account-pages.ts), a centered card with the ways to sign in
// (sign-in-choices.ts).
const SIGN_IN_STYLE = `
:root{--paper:#f7f5ef;--ink:#14130f;--muted:#6b6a62;--forest:#2f5d46;--rule:rgba(20,19,15,.14);--card:#fffdf8;--warn:#fff6e0;--warn-line:#f0c36d;--shadow:0 1px 2px rgba(20,19,15,.05),0 12px 36px rgba(20,19,15,.08)}
@media (prefers-color-scheme:dark){:root{--paper:#10120f;--ink:#ecebe5;--muted:#9a9a92;--forest:#8fc3a5;--rule:rgba(236,235,229,.14);--card:#171a16;--warn:#2a2414;--warn-line:#8a6d2b;--shadow:0 1px 2px rgba(0,0,0,.3),0 12px 36px rgba(0,0,0,.35)}}
*{box-sizing:border-box}
html,body{margin:0;background:var(--paper);color:var(--ink)}
body{font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased;min-height:100vh;display:flex}
main{width:100%;max-width:420px;margin:auto;padding:48px 20px 32px;display:flex;flex-direction:column;align-items:center}
a{color:inherit;text-underline-offset:3px}
.brand{display:flex;align-items:center;gap:10px;font:700 24px Georgia,"Times New Roman",serif;letter-spacing:-.4px;text-decoration:none;margin-bottom:22px}
.brand .mark{width:30px;height:30px;flex:none}
.card{width:100%;background:var(--card);border:1px solid var(--rule);border-radius:18px;padding:30px 28px 22px;box-shadow:var(--shadow)}
h1{font:700 26px/1.15 Georgia,"Times New Roman",serif;letter-spacing:-.5px;margin:0 0 20px;text-align:center}
.who{color:var(--muted);font-size:14px;text-align:center;margin:-12px 0 18px;overflow-wrap:anywhere}
.box{border:1px solid var(--warn-line);background:var(--warn);border-radius:10px;padding:9px 12px;margin:0 0 16px;font-size:14px}
.trust{display:flex;align-items:center;justify-content:center;gap:6px;color:var(--muted);font-size:13px;margin:18px 0 0}
.trust svg{width:14px;height:14px;flex:none}
@media (max-width:420px){.card{padding:26px 18px 18px}}${SIGN_IN_CHOICES_CSS}`;

const LOCK =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4.5" y="10" width="15" height="11" rx="2.5"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>';

/** The sign-in page (/sign-in, sign-in.ts): the ways to sign in, in the one
 *  arrangement (sign-in-choices.ts: Google; under Other an emailed link and
 *  Microsoft when on; the terms), as same-origin forms (worker.ts
 *  isCrossSiteWrite) that carry where to go after. No script.
 *  brand: the host's (brand.ts), for the name at the top. As a step of
 *  "Get started" it looks like the other steps: signInStepHTML (start-pages.ts). */
export function signInPageHTML(v: { action: string; next: string; microsoft: boolean; error?: string; email?: string; fromField?: boolean; signedInAs?: string; chooseAccount?: boolean; brand?: Brand; lang: Lang; way?: string; /** The company of the invite link they come from */ joining?: string | null }): string {
  const brand = v.brand || DEFAULT_BRAND;
  const s = stringsOf(v.lang).signIn;
  const t = (k: keyof typeof s) => escapeHtml(s[k]);
  // What is wrong: with the typed address, at its field; else above
  const typed = v.email !== undefined;
  return `<!doctype html>
<html lang="${langTag(v.lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer"><meta name="color-scheme" content="light dark"><title>${t("title")} · ${escapeHtml(brand.name)}</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>${SIGN_IN_STYLE}${LANG_MENU_CSS}.lang{position:absolute;top:18px;right:22px}</style></head><body>${langMenu(v.lang, (l) => langHref(`${v.action}?next=${encodeURIComponent(v.next)}${v.signedInAs || v.chooseAccount ? "&switch=1" : ""}${v.way ? `&way=${encodeURIComponent(v.way)}` : ""}`, l))}<main>
<a class="brand" href="/">${MARK}<span>${escapeHtml(brand.name)}</span></a>
<div class="card">
<h1>${t("title")}</h1>
${v.joining ? `<p class="who">${escapeHtml(fill(stringsOf(v.lang).invite.toJoin, { company: v.joining }))}</p>` : ""}${v.signedInAs ? `<p class="who">${escapeHtml(fill(s.signedInAs, { email: v.signedInAs }))}</p>` : ""}${v.error && !typed ? `<div class="box" role="alert">${escapeHtml(v.error)}</div>` : ""}
${signInChoices({ ...v, brand: brand.name, emailError: typed ? v.error : undefined, open: !!v.error })}
</div>
<p class="trust">${LOCK}<span>${t("trust")}</span></p>
</main></body></html>`;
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
  /** It only puts something on sale (stripe-sell.ts) */
  sells?: boolean;
}

/** The confirm page of a live Stripe request: exactly what is sent, then
 *  Confirm or Reject (a POST to the same address, decision=...). */
export function liveApprovalPageHTML(v: LiveApprovalView, action: string): string {
  const row = (k: string, val: string) => `<li><strong>${escapeHtml(k)}:</strong> ${escapeHtml(val)}</li>`;
  return page(
    "Approve a live Stripe request",
    `<h1>Send this to your live Stripe account?</h1>
<p class="muted">Your agent asked for it, for ${escapeHtml(v.companyName)}. ${v.sells ? "It puts something on sale: customers pay into the company's own Stripe account." : "It moves real money or changes what customers pay."}</p>
<ul class="gone">${row("Request", v.request)}${v.amounts.length ? row("Amount", v.amounts.join(", ")) : ""}${v.ids.length ? row("Ids", v.ids.join(", ")) : ""}</ul>
<p class="can">What it does:</p>
<ul class="gone">${v.what.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul>
<div class="box">Confirm sends it to Stripe once.</div>
<form method="post" action="${escapeHtml(action)}">
<div class="actions"><button type="submit" name="decision" value="approve" class="primary">Confirm</button><button type="submit" name="decision" value="reject">Reject</button></div>
</form>`
  );
}

/** One verified account for all the founder's companies (stripe-owner.ts). */
export function ownerAccountPageHTML(v: { companyName: string; seller: string; phone: string }, action: string): string {
  return page(
    "One Stripe account for your companies",
    `<h1>Use this Stripe account for all your companies?</h1>
<p class="muted">The verified account of ${escapeHtml(v.companyName)}, with no sales yet.</p>
<ul class="gone"><li>Customers buy from <strong>${escapeHtml(v.seller)}</strong>, with nothing to set up per company: checkouts, payment links, subscriptions, coupons, refunds.</li>${v.phone ? `<li>Support phone they see: ${escapeHtml(v.phone)}</li>` : ""}<li>Only for companies nobody else is in. Each one's sales are marked with its name; they can see each other's data there.</li><li>Before someone joins a company, it needs its own Stripe account. What was sold stays on this one.</li><li>${escapeHtml(v.companyName)} has no account of its own afterwards.</li><li>Stripe sees them as one seller: a problem with one can pause payments for all.</li></ul>
<form method="post" action="${escapeHtml(action)}">
<div class="actions"><button type="submit" name="decision" value="approve" class="primary">Confirm</button><button type="submit" name="decision" value="reject">Reject</button></div>
</form>`
  );
}

/** The page frame, for confirm pages built elsewhere (ads-approval.ts). */
export const consentPage = (title: string, body: string, top = "") => page(title, body, "en", top);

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

/** The attestation page (attest.ts): for a company that holds customer
 *  data, the sentence with one box, for one connection. A POST to the same
 *  address. done: the tick was stored. */
export function attestPageHTML(v: { companyName: string; clientName: string; email: string; text: string; note: string; action?: string; done?: boolean; missing?: boolean }): string {
  const name = escapeHtml(v.companyName);
  if (v.done) return page(`${v.companyName}: confirmed`, `<h1>Confirmed</h1><p class="muted">${escapeHtml(v.clientName)} works on ${name} again. Go back to your chat and ask it to try again.</p>`);
  return page(
    `Confirm your AI for ${v.companyName}`,
    `<h1>Confirm your AI for ${name}</h1>
<p class="muted">${escapeHtml(v.email)} · ${escapeHtml(v.clientName)}</p>
<p class="can">${name} only works with AI accounts covered by a data processing agreement (DPA). Confirm it once for this connection; it counts 180 days.</p>
<form method="post" action="${escapeHtml(v.action || "")}">
<label class="type"><input type="checkbox" name="agree" value="1" required style="display:inline;width:auto;margin:0 8px 0 0"> ${escapeHtml(v.text)}</label>
${v.missing ? `<p class="wrong">Tick the box to confirm. Nothing was stored.</p>` : ""}
<p class="muted">${escapeHtml(v.note)}</p>
<div class="actions"><button type="submit" class="primary">Confirm</button></div>
</form>
<p class="can">Not covered? Don't tick it: use an AI account that is, or ask an admin.</p>`
  );
}

/** /attest/<company> without a connection (attest.ts): the person's own
 *  connections to confirm for it, in one form. next: the steps after joining,
 *  where this question came in between. done: stored. */
export function confirmAiPageHTML(v: { companyName: string; email: string; form: string; next?: string | null; done?: boolean }): string {
  const name = escapeHtml(v.companyName);
  const on = `<p class="can"><a href="${escapeHtml(v.next || "/dashboard")}">${v.next ? (v.done ? "Go on" : "Not now") : "Dashboard"}</a></p>`;
  if (v.done) return page(`${v.companyName}: confirmed`, `<h1>Confirmed</h1><p class="muted">What you ticked works on ${name}.</p>${on}`);
  return page(`Confirm your AI for ${v.companyName}`, `<h1>Confirm your AI for ${name}</h1><p class="muted">${escapeHtml(v.email)}</p><p class="can">${name} only works with AI accounts covered by a data processing agreement (DPA).</p>${v.form}${on}`);
}

/** The founder's yes to services outside the EU in an EU company
 *  (outside-eu-page.ts): what leaves and to whom, and one button that posts
 *  to the same address. can: this person may press it (on: the owner; off:
 *  the owner or an admin); else who may. */
export function outsideEuPageHTML(v: { companyName: string; on: boolean; since?: string | null; byEmail?: string | null; lines: { name: string; leaves: string }[]; can: boolean; action: string; done?: "on" | "off"; companyPage: string }): string {
  const name = escapeHtml(v.companyName);
  const back = `<p class="can"><a href="${escapeHtml(v.companyPage)}">${name}</a></p>`;
  if (v.done) {
    return page(
      `${v.companyName}: ${v.done === "on" ? "allowed" : "off"}`,
      `<h1>${v.done === "on" ? "Allowed" : "Turned off"}</h1><p class="muted">${
        v.done === "on" ? `AI models, phone and Git repos work for ${name} now. Go back to your chat and ask it to try again.` : `AI models outside the EU, phone and Git repos are off for ${name} again.`
      }</p>${back}`
    );
  }
  const list = `<ul class="gone">${v.lines.map((l) => `<li><strong>${escapeHtml(l.name)}</strong>: ${escapeHtml(l.leaves)}</li>`).join("")}</ul>`;
  if (v.on) {
    const when = v.since ? ` on ${escapeHtml(v.since.slice(0, 10))}` : "";
    return page(
      `${v.companyName}: services outside the EU`,
      `<h1>Services outside the EU are on</h1>
<p class="muted">${name} keeps its data in the EU. Allowed${v.byEmail ? ` by ${escapeHtml(v.byEmail)}` : ""}${when}:</p>
${list}${
        v.can
          ? `<form method="post" action="${escapeHtml(v.action)}"><input type="hidden" name="on" value="0"><div class="actions"><button type="submit">Turn off</button></div></form>`
          : `<p class="can">Only the owner or an admin turns this off.</p>`
      }${back}`
    );
  }
  return page(
    `${v.companyName}: services outside the EU`,
    `<h1>Allow services outside the EU?</h1>
<p class="muted">${name} keeps its data in the EU. With your yes, these work, and send data outside the EU:</p>
${list}${
      v.can
        ? `<form method="post" action="${escapeHtml(v.action)}"><input type="hidden" name="on" value="1"><div class="actions"><button type="submit" class="primary">Allow</button></div></form>
<p class="can">Not now? Close this page: they stay off.</p>`
        : `<p class="can">Only the company's owner allows this.</p>`
    }${back}`
  );
}
