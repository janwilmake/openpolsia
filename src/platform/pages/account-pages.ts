// The signed-in founder's pages, each with the menu (account-nav.ts):
// - /dashboard: every company they own or are a member of, A to Z (each
//   followed by the ones this person put under it, indented with a └ per
//   level: company-tree.ts), with the EU mark after the name of one stored
//   in the EU (eu-mark.ts), its live own domains as links, each pending one with the address the
//   app runs at meanwhile (its apps-domain address when it has neither),
//   the domains it holds without an app (parked: dim, with when they renew
//   or end), its live apps (each to its live address) and its repos, each
//   to its page (/repo/<slug>/<repo>), and one line of what is there:
//   its MCP calls a day this week as a sparkline (when any), this month's
//   visitors (with a trend) and forms sent, revenue and cost (the owner's),
//   its phone numbers, its connected social accounts (the network's logo
//   and the handle, to the profile); a company with others under it has an
//   arrow that closes it to one line of totals (totalsHtml, TREE_SCRIPT);
//   for its owner a bin, a menu that asks their AI to delete it
//   (deleteCompany: Open in Claude, Open in Grok Bot, Copy prompt); Turn on
//   daily ideas (routines-button.ts) and Add to ▾. With none: the interview (first-run.ts) for who has nothing yet
//   (waitlist.ts standing), their open invites, else the signed-in address and Get started; and Use
//   another account (Log out, then the sign-in page).
// - /dashboard/<company>: one company (the EU mark in its header, too):
//   for the owner its Setup card (setup-card.ts: the setup plan's open
//   items, one Set up button, the done line, Not for us), with the Next
//   line above it only for a step that guards the plan; its addresses (own domains with
//   live or pending, a pending one with where the app runs meanwhile, and
//   a link to each one's settings, the parked domains, the apps-domain
//   address, the email address), its live apps (each to its live
//   address), its repos and its domain pages; for admins and the owner
//   its secrets with their level (the owner's account secrets and their
//   switch here: the owner only; moving one is the MCP's moveSecret).
// - /account: Connected agents (id agents; /mcp in a browser, signed in,
//   sends here): the MCP address to paste, the landing page's "Also works
//   in" row (landing.ts), the agents one row per client with Revoke (POST
//   /api/mcp/grants/:id/revoke) and Revoke all (POST /api/mcp/grants/revoke,
//   worker.ts); About you (who the founder is, founder-intro.ts: text, links,
//   Edit, Delete); Export my data and Delete my account, each only emails the
//   founder a link (the same flows as exportAccount and deleteAccount:
//   account.ts, account-routes.ts); the menu has Log out.
// The return addresses of Stripe and Cloudflare that land on /dashboard
// (and /dashboard/<company>) get one line (NOTICES), from a fixed list:
// nothing from the URL is shown. New terms the founder was notified of get
// a line with OK, and so do the terms themselves for an account that never
// accepted them (from before sign-in asked; it blocks nothing). The site's look (public/pricing.html, the billing page).
import { escapeHtml } from "../types";
import type { PasskeyFirst, PasskeyLine } from "../stepup";
import { PASSKEY_HERE_SCRIPT } from "../passkey-client";
import type { DashboardInvite } from "../waitlist";
import type { GrantListItem } from "../../mcp/mcp-oauth";
import { DEFAULT_BRAND, brandTemplate, brandText, type Brand } from "../brand";
import type { OverviewCompany, OverviewDomain, OverviewParked, OverviewRepo } from "../overview";
import { INTRO_MAX, type FounderIntro } from "../founder-intro";
import type { PersonalSocials } from "../../capabilities/social/account-socials";
import { xSharePriceLine } from "../../capabilities/social/x-price";
import { ACCOUNT_NAV_CSS, SIGN_OUT_PATH, SIGN_OUT_THEN_SIGN_IN, accountNav, avatar, type AccountPage } from "./account-nav";
import { ALSO_CSS, type WaitlistView } from "./landing";
import { startAiAddPath, startAiOptions } from "./start-ais";
import { interviewCard } from "./interview-card";
import { DEFAULT_LANG, agreeEnglish, stringsOf, type Lang } from "../strings";
import { CHEVRON, ROUTINES_CSS, ROUTINES_LINE, ROUTINES_SCRIPT, nextLine, promptMenu, routinesButton, type RoutinesButton } from "./routines-button";
import { forCompany, stepOfId, type StepId } from "../founder-step";
import { GET_PAID_BUTTON, GET_PAID_CSS, getPaidLines, type PayCountry } from "./get-paid-button";
import { CONNECT_CSS } from "./connect-rows";
import { SETUP_CARD_CSS, isGuard, setupCard } from "./setup-card";
import type { PlanRow } from "../setup-plan";
import { GET_PAID_PATH } from "../founder-step";
import { ACCOUNT_CALENDARS_CSS, accountCalendarsHTML, calendarAskHTML, companyCalendarsHTML, type AccountCalendars } from "../../capabilities/calendar/pages/calendars";
import type { CompanyCalendar } from "../../capabilities/calendar/calendar-share";
import { PERSONAL_SOCIALS_CSS, networkIcon, personalSocialsHTML } from "./personal-socials";
import { claudeAddUrl } from "./site-kit";
import { FORM_CSS, FORM_DASHBOARD } from "../../mcp/pages/form-page";
import { SITE_CHROME_CSS, siteFooter } from "./site-chrome";
import type { OverviewMoney, OverviewTraffic } from "../overview-numbers";
import { moneyText } from "../../capabilities/payments/money";
import { AI_ACCESS_LABEL, SHARING_FIRST } from "../ai-access-text";
import type { AutoConnectView, Paused } from "../claude-org";
import type { ToConfirm } from "../ai-confirm";
import { CONFIRM_CSS, confirmForm, confirmLines } from "./ai-confirm-parts";
import { CUSTOMER_DATA_HINT, CUSTOMER_DATA_LABEL, CUSTOMER_DATA_WAITS_HINT, rulesSeen, type CustomerDataCardView } from "../customer-data";
import { OUTSIDE_EU_CARD } from "../outside-eu";
import { DPA_WAITS_ASK, OUTSIDE_EU_HINT, OUTSIDE_EU_SWITCH, OUTSIDE_EU_WAITS, OUTSIDE_EU_WAITS_HINT } from "../dpa-waits-yes";
import { STRICTER_PRIVACY } from "../subprocessors";
import type { OutsideEuStops } from "../outside-eu-switch";
import { companyPath } from "../company-path";
import { AGENTS_BUYING_PATH, MANDATE, eurText, mandateText } from "../../capabilities/payments/agent-mandate";
import { DPA_LABEL, dpaPath, type DpaAcceptance, type DpaDetails } from "../company-dpa-text";
import { EU_MARK_CSS, euMark } from "./eu-mark";

export const ADD_TO_CLAUDE_URL = claudeAddUrl();
const MCP_ADDRESS = "https://openpolsia.com/mcp";

/** One line for a return address that lands on the dashboard: [query
 *  parameter, value ("*": any), text]. The first that matches is shown. */
const NOTICES: [string, string, string][] = [
  ["billing", "success", "Subscribed. Thank you."],
  ["billing", "cancelled", "Checkout cancelled. Nothing was charged."],
  ["payments", "connected", "Stripe: live payments are set up."],
  ["payments", "client", "Stripe: these live payments are set up in your client's name, on the link we emailed them. Ask Claude to send it again (setupPayments for)."],
  ["payments", "error", "Stripe's verification didn't open. Ask Claude to run setupPayments again."],
  ["deleted", "1", "Company deleted."],
  // After an emailed sign-in link on the way to another page (sign-in.ts OWN)
  ["own", "page", "You're signed in. Go back to the page you came from."],
  ["domain_cf", "expired", "That Cloudflare link expired. Ask Claude for a new one."],
  ["domain_cf", "*", "Connect with Cloudflare didn't finish. Ask Claude for a new link."]
];

/** connected: an AI app was connected just now (own=1: nothing left to do) */
export function movedNotice(params: URLSearchParams, o: { lang?: Lang; connected?: boolean } = {}): string | null {
  if (params.get("own") === "1") return o.connected ? null : stringsOf(o.lang ?? DEFAULT_LANG).signIn.connectAgain;
  for (const [key, value, text] of NOTICES) {
    const v = params.get(key);
    if (v !== null && (value === "*" || v === value)) return text;
  }
  return null;
}

/** agree: the version in force, for an account that never accepted one
 *  (terms-versions.ts unacceptedTerms); else new terms (pendingTerms) */
export type TermsNotice = { id: string; agree: true } | { id: string; agree?: undefined; effectiveAt: string; url: string | null };

/** "New terms from 1 Feb 2027. Read · OK": a notice about new terms went
 *  out to this founder and they haven't OK'd it (terms-versions.ts
 *  pendingTerms). url: a path on the site or an https link, else /terms. */
export function termsLine(t: TermsNotice): string {
  const ok = `<button type="button" class="sec sm" data-version="${escapeHtml(t.id)}" onclick="acceptTerms(this)">OK</button>`;
  if (t.agree) return `<p class="terms" id="terms"><span>${agreeEnglish("With OK")}</span> ${ok}</p>`;
  const d = new Date(t.effectiveAt);
  const date = Number.isFinite(d.getTime()) ? `${d.getUTCDate()} ${d.toLocaleString("en-GB", { month: "short", timeZone: "UTC" })} ${d.getUTCFullYear()}` : "";
  const href = t.url && (/^\/(?!\/)[A-Za-z0-9/_.#-]*$/.test(t.url) || /^https:\/\/[^\s"'<>]+$/.test(t.url)) ? t.url : "/terms";
  return `<p class="terms" id="terms">New terms${date ? ` from ${escapeHtml(date)}` : ""}. <a href="${escapeHtml(href)}" target="_blank" rel="noopener">Read</a> ${ok}</p>`;
}

const TERMS_SCRIPT = `function acceptTerms(btn) {
  btn.disabled = true;
  fetch('/api/terms/accept', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ version: btn.getAttribute('data-version') }) })
    .then(function(r) { if (r.ok) document.getElementById('terms').remove(); else btn.disabled = false; })
    .catch(function() { btn.disabled = false; });
}`;

// The account page's buttons: the same POSTs as exportAccount and
// deleteAccount over MCP (account-routes.ts: signed in, same origin; the
// limits of account.ts); each only emails a link. The answer goes in the
// line under the button.
const ACCOUNT_SCRIPT = `function account(btn, path, done) {
  var line = document.getElementById(btn.getAttribute('data-line'));
  btn.disabled = true;
  fetch(path, { method: 'POST', credentials: 'include' })
    .then(function(r) { return r.json(); })
    .then(function(d) { line.textContent = d && d.ok ? done : (d && d.error) || 'Try again.'; if (!(d && d.ok)) btn.disabled = false; })
    .catch(function() { line.textContent = 'Try again.'; btn.disabled = false; });
}`;

// About you (POST /api/account/intro, account-routes.ts)
const INTRO_SCRIPT = `function introEdit(on) {
  document.getElementById('intro-form').hidden = !on;
  document.getElementById('intro-view').hidden = on;
  if (on) document.getElementById('intro-text').focus();
}
function introSend(btn, body) {
  var line = document.getElementById('intro-line');
  btn.disabled = true;
  fetch('/api/account/intro', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify(body) })
    .then(function(r) { return r.json(); })
    .then(function(d) { if (d && d.ok) { location.reload(); return; } line.textContent = (d && d.error) || 'Try again.'; btn.disabled = false; })
    .catch(function() { line.textContent = 'Try again.'; btn.disabled = false; });
}
function introSave(form) {
  introSend(form.querySelector('button'), { intro: form.intro.value, links: form.links.value.split(/\\s+/).filter(Boolean) });
  return false;
}`;

// Confirm in the chat (confirm-switch.ts; POST /api/account/confirm-in-chat,
// account-routes.ts). The line beside the switch is kept with each time it
// was turned on: what they agreed to. Orders in other companies' apps came
// later: only for who agreed to this very line (confirm-in-chat.ts), so a
// change here asks everyone again before their next order
export const CONFIRM_LABEL = "Confirm in the chat";
export const CONFIRM_RISK =
  "Your AI can do what now needs your click (payments, limits, keys, handovers), and order in other companies' apps with your saved card, once you say yes in the chat. At your own risk: an AI can get it wrong or be tricked.";
/** Beside the switch when they turned it on with an earlier line */
export const CONFIRM_AGAIN = "You turned it on before orders were part of it: turn it off and on again to add them.";
/** What stays out of it, in one line (beside the switch, /help's voice) */
export const CONFIRM_STILL = "Still in the browser: rules, your first card, Stripe's identity check, connecting accounts and deleting your account.";
const CONFIRM_SCRIPT = `${PASSKEY_HERE_SCRIPT}
function confirmInChat(box, retried) {
  var on = box.checked;
  box.disabled = true;
  var back = function() { box.checked = !on; box.disabled = false; alert('Try again.'); };
  fetch('/api/account/confirm-in-chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ on: on }) })
    .then(function(r) { return r.json(); })
    .then(function(d) { if (d && d.ok) box.disabled = false; else if (d && d.verify) { box.checked = false; if (retried) { location.href = d.verify; return; } passkeyHere(d.purpose).then(function() { box.checked = on; confirmInChat(box, true); }, function() { location.href = d.verify; }); } else back(); })
    .catch(back);
}`;

// The Secrets card: the owner's switch for their account secrets here, and an
// open link cancelled (POST /api/company/<id>/secrets/..., worker.ts; never a value)
const SECRETS_SCRIPT = `function secretsPost(path, body, el) {
  var id = document.getElementById('secrets').getAttribute('data-company');
  el.disabled = true;
  fetch('/api/company/' + encodeURIComponent(id) + '/secrets/' + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify(body) })
    .then(function(r) { return r.json(); })
    .then(function(d) { if (d && d.ok) { location.reload(); return; } alert((d && d.error) || 'Try again.'); el.disabled = false; })
    .catch(function() { el.disabled = false; });
}
function accountSecrets(btn) {
  secretsPost('account', { on: btn.getAttribute('data-on') === '1' }, btn);
}
function cancelSecretLink(btn) {
  secretsPost('cancelLink', { name: btn.getAttribute('data-name'), level: btn.getAttribute('data-level') }, btn);
}`;

// The company page's switch "Only use providers with a data processing agreement" (POST
// /api/company/<id>/customer-data, worker.ts; customer-data.ts)
const CUSTOMER_DATA_SCRIPT = `function customerData(box) {
  var id = document.getElementById('customer-data').getAttribute('data-company');
  var on = box.checked;
  box.disabled = true;
  fetch('/api/company/' + encodeURIComponent(id) + '/customer-data', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ on: on }) })
    .then(function(r) { return r.json(); })
    .then(function(d) { if (d && d.ok) { if (d.phoneKeyNotReplaced) alert(d.phoneKeyNotReplaced); location.reload(); return; } box.checked = !on; box.disabled = false; alert((d && d.error) || 'Try again.'); })
    .catch(function() { box.checked = !on; box.disabled = false; });
}
function customerDataAllow(btn) {
  btn.disabled = true;
  fetch('/api/company/' + encodeURIComponent(document.getElementById('customer-data').getAttribute('data-company')) + '/customer-data', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ allow: true }) })
    .then(function(r) { return r.json(); })
    .then(function(d) { if (d && d.ok) location.reload(); else { btn.disabled = false; alert((d && d.error) || 'Try again.'); } })
    .catch(function() { btn.disabled = false; alert('Try again.'); });
}`;

// The company page's switch under its email address (POST
// /api/company/<id>/owner-mail, email/owner-mail.ts; worker.ts)
const OWNER_MAIL_SCRIPT = `function ownerMail(box) {
  var on = box.checked;
  box.disabled = true;
  var back = function() { box.checked = !on; box.disabled = false; alert('Try again.'); };
  fetch('/api/company/' + encodeURIComponent(box.getAttribute('data-company')) + '/owner-mail', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ on: on, rules: box.hasAttribute('data-rules'), seen: box.getAttribute('data-rules') }) })
    .then(function(r) { return r.json(); })
    .then(function(d) { if (d && d.ok) { if (box.hasAttribute('data-reload')) location.reload(); else box.disabled = false; } else if (d && d.rules) { alert(d.error); location.reload(); } else back(); })
    .catch(back);
}`;

// The company page's "Show revenue publicly" (POST /api/company/<id>/revenue-public,
// worker.ts; revenue-public.ts): the owner reads what it does first; on and
// off, then the page again (its link)
const REVENUE_SCRIPT = `function revenuePublic(box) {
  var on = box.checked;
  if (on && !confirm(box.getAttribute('data-confirm'))) { box.checked = false; return; }
  box.disabled = true;
  var back = function() { box.checked = !on; box.disabled = false; alert('Try again.'); };
  fetch('/api/company/' + encodeURIComponent(box.getAttribute('data-company')) + '/revenue-public', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ on: on, agreed: on }) })
    .then(function(r) { return r.json(); })
    .then(function(d) { if (d && d.ok) location.reload(); else back(); })
    .catch(back);
}`;

/** "Show revenue publicly" (revenue-public.ts): the owner's switch and, while
 *  on, the public page's link; others see only the link */
export interface RevenueCardView {
  on: boolean;
  owner: boolean;
  url: string;
  confirm: string;
  label: string;
  /** The owner's, while on: the numbers' time, or why there are none */
  status?: string;
}
function revenueCard(companyId: string, r: RevenueCardView): string {
  const sw = r.owner
    ? `<li><label class="sw fwd"><input type="checkbox" role="switch" data-company="${escapeHtml(companyId)}" data-confirm="${escapeHtml(r.confirm)}"${r.on ? " checked" : ""} onchange="revenuePublic(this)"><span>${escapeHtml(r.label)}</span></label></li>`
    : "";
  const link = r.on ? `<li><span class="name">${extUrl(r.url)}</span><span class="end">public</span></li>` : "";
  const status = r.on && r.status ? `<li><span class="name muted">${escapeHtml(r.status)}</span></li>` : "";
  return `<div class="card" id="revenue"><h2>Revenue</h2><ul class="rows">${sw}${link}${status}</ul></div>`;
}

// The company page's DPA card (POST /api/company/<id>/dpa, worker.ts;
// company-dpa.ts): the name in the tick follows the legal name. Without script
// the form posts to the page itself, which only shows it again: nothing is
// accepted, and nothing typed gets into the address
const DPA_SCRIPT = `function dpaName(i) {
  document.getElementById('dpa-name').textContent = i.value.trim() || 'the business';
}
function dpaAccept(f) {
  var id = document.getElementById('dpa').getAttribute('data-company');
  var b = f.querySelector('button');
  var v = function(n) { return f.elements[n].value; };
  b.disabled = true;
  fetch('/api/company/' + encodeURIComponent(id) + '/dpa', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ legalName: v('legalName'), regNo: v('regNo'), address: v('address'), contactEmail: v('contactEmail'), accept: f.elements.accept.checked }) })
    .then(function(r) { return r.json(); })
    .then(function(d) { if (d && d.ok) { location.reload(); return; } b.disabled = false; alert((d && d.error) || 'Try again.'); })
    .catch(function() { b.disabled = false; });
  return false;
}`;

// Revoke one grant, or all of a client's (one POST); then /account#agents again
const REVOKE_SCRIPT = `function revoked() {
  history.replaceState(null, '', location.pathname + location.search + '#agents');
  location.reload();
}
function revoke(btn) {
  var id = btn.getAttribute('data-grant');
  if (!id || !confirm('Revoke this agent? It stops working at once.')) return;
  btn.disabled = true;
  fetch('/api/mcp/grants/' + encodeURIComponent(id) + '/revoke', { method: 'POST', credentials: 'include' })
    .then(function(r) { if (r.ok) revoked(); else btn.disabled = false; })
    .catch(function() { btn.disabled = false; });
}
function revokeAll(btn) {
  var ids = (btn.getAttribute('data-grants') || '').split(' ').filter(Boolean);
  if (!ids.length || !confirm('Revoke these ' + ids.length + ' agents? They stop working at once.')) return;
  btn.disabled = true;
  fetch('/api/mcp/grants/revoke', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ ids: ids }) })
    .then(function(r) { if (r.ok) revoked(); else btn.disabled = false; })
    .catch(function() { btn.disabled = false; });
}`;

// Closes and opens a company with others under it, kept in localStorage per
// account: the ids of the closed ones. Stands before the list and follows it
// as it comes in, so a closed one is closed at the first paint. Without
// script: no arrows, all open. data-n: how many rows are under it.
const TREE_SCRIPT = `(function () {
  var card = document.currentScript.parentNode, key = 'closed-companies:' + card.getAttribute('data-me'), closed;
  try { closed = JSON.parse(localStorage.getItem(key)); } catch (e) {}
  if (!Array.isArray(closed)) closed = [];
  function draw() {
    var until = 0;
    card.querySelectorAll('.cos > li').forEach(function (li, i) {
      var btn = li.querySelector('.tg'), under = i < until;
      li.hidden = under;
      if (!btn) return;
      var shut = closed.indexOf(btn.getAttribute('data-id')) >= 0;
      btn.hidden = false;
      btn.setAttribute('aria-expanded', String(!shut));
      if (shut && !under) until = i + 1 + Number(btn.getAttribute('data-n'));
    });
  }
  var coming = new MutationObserver(draw);
  coming.observe(card, { childList: true, subtree: true });
  document.addEventListener('DOMContentLoaded', function () { coming.disconnect(); draw(); });
  card.addEventListener('click', function (e) {
    var btn = e.target.closest('.tg');
    if (!btn) return;
    var id = btn.getAttribute('data-id'), at = closed.indexOf(id);
    if (at < 0) closed.push(id); else closed.splice(at, 1);
    draw();
    try { localStorage.setItem(key, JSON.stringify(closed)); } catch (e) {}
  });
})();`;

// The billing page's tokens (pages/billing.ts, public/pricing.html); the
// domain page (domain-page.ts) uses it too
export const DASHBOARD_CSS = `
:root{--red:#b42318;--paper:#f7f5ef;--ink:#14130f;--muted:#6b6a62;--forest:#2f5d46;--leaf:rgba(47,93,70,.08);--leaf-line:rgba(47,93,70,.28);--rule:rgba(20,19,15,.14);--card:#fffdf8;--amber:#b7791f;--sans:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;--serif:Georgia,'Times New Roman',serif}
@media (prefers-color-scheme:dark){:root{--red:#d9534f;--paper:#10120f;--ink:#ecebe5;--muted:#9a9a92;--forest:#8fc3a5;--leaf:rgba(143,195,165,.08);--leaf-line:rgba(143,195,165,.3);--rule:rgba(236,235,229,.16);--card:#171a16;--amber:#e3b55b}}
*{margin:0;padding:0;box-sizing:border-box}
html,body{background:var(--paper);color:var(--ink)}
body{font-family:var(--sans);font-size:15px;line-height:1.5;-webkit-font-smoothing:antialiased;min-height:100vh;display:flex;flex-direction:column}
a{color:inherit;text-underline-offset:3px}
.wrap{width:100%;max-width:820px;margin:0 auto;padding:0 24px}
:root{--site-w:828px}
main.wrap{flex:1;padding-top:36px;padding-bottom:28px}
h1{font-family:var(--serif);font-weight:700;font-size:clamp(28px,4vw,38px);line-height:1.1;letter-spacing:-.8px}
h1 small{font:400 15px var(--sans);color:var(--muted);letter-spacing:0;margin-left:8px}
h2{font:600 12px var(--sans);text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin-bottom:6px}
.head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:18px}
.crumb{font-size:14px;color:var(--muted);margin-bottom:6px}
.crumb a{color:var(--muted)}
.notice,.terms{font-size:14px;border-radius:12px;padding:10px 14px;margin-bottom:16px;border:1px solid var(--leaf-line);background:var(--leaf)}
.notice.warn{border-color:var(--amber)}
.notice.warn a{font-weight:600;color:inherit}
.terms{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.terms span{flex:1;min-width:min(100%,260px)}
.card{background:var(--card);border:1px solid var(--rule);border-radius:14px;padding:6px 20px;min-width:0}
.card+.card{margin-top:16px}
.card h2{margin-top:12px}
.cta{display:inline-flex;align-items:center;gap:8px;font:600 14px var(--sans);color:var(--paper);background:var(--ink);border-radius:999px;padding:9px 18px;text-decoration:none;white-space:nowrap}
.cta svg{width:15px;height:15px}
.cta.big{font-size:17px;padding:14px 26px}
.hint,.muted{color:var(--muted);font-size:14px}
.card.loose{margin-top:16px}
.pill{font:600 11.5px var(--sans);letter-spacing:.2px;border-radius:999px;padding:2px 9px;background:var(--forest);color:var(--paper);white-space:nowrap}
.pill.off{background:var(--rule);color:var(--ink)}
button{font:600 13px var(--sans);border-radius:999px;padding:5px 12px;cursor:pointer;border:1px solid var(--rule);background:transparent;color:var(--ink);white-space:nowrap}
button:hover{border-color:var(--muted)}
button:disabled{opacity:.5;cursor:default}
/* rows: one per company, address or agent */
ul.rows{list-style:none}
.rows li{display:flex;align-items:center;gap:10px 14px;padding:9px 0;border-top:1px solid var(--rule);min-width:0}
.rows li:first-child{border-top:0}
.rows .name{font-weight:600;min-width:0;overflow-wrap:anywhere}
.rows a.name{text-decoration:none}
.rows a.name:hover{text-decoration:underline}
.rows .end{margin-left:auto;display:flex;align-items:center;gap:10px;flex:none;color:var(--muted);font-size:13.5px;white-space:nowrap}
.rows .end a{color:var(--muted)}
.rows.cos li{position:relative;display:grid;grid-template-columns:minmax(120px,240px) 1fr;align-items:baseline;padding-right:36px}
.rt.bin{position:absolute;top:4px;right:-8px;display:grid;place-items:center;width:34px;height:34px;border-radius:8px;color:var(--muted)}
.bin summary{display:grid;place-items:center;width:100%;height:100%;border-radius:8px}
.bin svg{width:16px;height:16px}
.rt.bin .menu{left:auto;right:0}
.bin:hover{color:var(--ink)}
.bin summary:focus-visible{color:var(--ink);outline:2px solid var(--forest);outline-offset:-2px}
/* the arrow of a company with others under it; closed: its totals for its list */
.tg{position:absolute;top:6px;left:-9px;display:grid;place-items:center;width:28px;height:28px;padding:0 0 0 4px;border:0;border-radius:8px;color:var(--muted)}
.tg svg{width:14px;height:14px}
.tg:hover{color:var(--ink)}
.tg:focus-visible{color:var(--ink);outline:2px solid var(--forest);outline-offset:-2px}
.tg[aria-expanded=true] svg{transform:rotate(90deg)}
.tg:not([hidden])~.co{padding-left:20px}
.doms{display:flex;flex-wrap:wrap;gap:2px 14px;font-size:14px;min-width:0}
.doms a{color:var(--forest);overflow-wrap:anywhere}
.doms .dim,.doms .dim a{color:var(--muted)}
.doms .to{display:inline-block;color:var(--muted)}
.runs{color:var(--muted);font-size:14px;min-width:0;overflow-wrap:anywhere}
.runs a{color:var(--forest)}
.doms .rp{display:inline-flex;align-items:center;gap:4px}
.doms .rp a{color:var(--ink)}
.doms svg{width:13px;height:13px;color:var(--muted);flex:none}
.doms .ri{display:inline-flex;margin-left:4px;vertical-align:-1px}
.dn{position:relative;display:inline-flex;align-items:center;gap:2px;margin-left:5px;color:var(--muted);font-size:12px;cursor:default;vertical-align:-1px}
.dn .pop{display:none;position:absolute;left:0;top:100%;z-index:5;gap:2px;padding:6px 10px;background:var(--card);border:1px solid var(--rule);border-radius:10px;white-space:nowrap;font-size:14px;box-shadow:0 4px 14px rgba(0,0,0,.08)}
.dn:hover .pop,.dn:focus-within .pop{display:grid}
.soc{flex-basis:100%;display:flex;flex-wrap:wrap;gap:2px 12px;font-size:13.5px}
.doms .soc a,.soc>span{display:inline-flex;align-items:center;gap:4px;color:var(--muted);text-decoration:none}
.doms .soc a:hover{color:var(--ink);text-decoration:underline}
.soc .dim{opacity:.55}
.soc .rev{color:var(--forest)}
.soc .rev svg{color:var(--forest)}
.soc .up{color:var(--forest)}
.soc .down{color:var(--amber)}
.soc .spark svg{width:60px;height:16px;color:var(--forest)}
.soc .stage{color:var(--ink);font-weight:600}
.soc .line{overflow-wrap:anywhere}
.doms.sum,.tg[aria-expanded=false]~.doms{display:none}
.tg[aria-expanded=false]~.doms.sum{display:flex}
.rows.adr li,.rows.team li,#secrets .rows li,#customer-data .rows li{flex-wrap:wrap}
#stricter-privacy section+section{border-top:1px solid var(--rule);padding-top:14px}
.offs{padding:4px 0 14px 20px;display:grid;gap:3px}
.rows.team .name{max-width:100%}
.rows.team .name small{display:block;font-weight:400;font-size:13.5px;color:var(--muted)}
.rows .end.mail,#secrets .rows .end{flex:0 1 auto;white-space:normal}
.rows .co{display:flex;align-items:center;gap:8px;min-width:0}
.ppl{display:inline-flex;align-items:center;flex:none}
.ppl .av{box-shadow:0 0 0 2px var(--card)}
.ppl .av+.av{margin-left:-6px}
.ppl .more{font-size:12px;color:var(--muted);margin-left:4px}
.url{font:14px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--ink);background:var(--paper);border:1px solid var(--rule);border-radius:10px;padding:8px 10px;width:100%;max-width:320px}
.connect{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:14px 0}
.connect .also{flex-basis:100%;margin-top:4px}
.ais{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;list-style:none;flex-basis:100%}
.ais .opt{display:flex;align-items:center;gap:10px;min-height:52px;padding:8px 12px;border:1px solid var(--rule);border-radius:12px;background:var(--card);font-weight:600;text-decoration:none;min-width:0}
.ais .opt:hover{border-color:var(--forest);background:var(--leaf)}
.ais .opt>span:not(.tile){min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ais .opt .tile{width:32px;height:32px;border-radius:9px}
.ais .opt .tile .logo{width:18px;height:18px}
.ais .opt>.ico{width:16px;height:16px;margin-left:auto;flex:none;color:var(--muted)}
@media (max-width:520px){.ais{grid-template-columns:1fr}}
.connect .other{font-size:13.5px;color:var(--muted)}
.rows.agents{border-top:1px solid var(--rule)}
.rows li.grp{display:block;padding:0}
.grp summary{display:flex;align-items:center;gap:10px 14px;padding:9px 0;cursor:pointer;list-style:none;min-width:0}
.grp summary::-webkit-details-marker{display:none}
.grp summary .name::after{content:" ▸";color:var(--muted);font-weight:400}
.grp details[open] summary .name::after{content:" ▾"}
#claude-team .rows li{flex-wrap:wrap}#claude-team .end{flex:0 1 auto;flex-wrap:wrap}
.fold summary{display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 12px;padding:10px 0;cursor:pointer;list-style:none}
.fold summary::-webkit-details-marker{display:none}
.fold summary h2{margin:0}
.fold summary h2::after{content:" ▸";color:var(--muted);font-weight:400}
.fold[open] summary h2::after{content:" ▾"}
.grp .rows{padding-left:16px}
.grp .rows .name{font-weight:400;color:var(--muted)}
.links{display:flex;gap:18px;flex-wrap:wrap;font-size:14px;margin-top:14px}
.links a{color:var(--forest)}
.empty{padding:28px 0 8px;display:grid;gap:14px;justify-items:start}
.empty strong{color:var(--ink);font-weight:600;overflow-wrap:anywhere}
.empty .other{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:6px 0 0}
.act{display:grid;gap:6px;justify-items:start;padding:16px 0}
.act a{color:var(--forest)}
.act .hint:empty{display:none}
.ask{display:grid;gap:10px;font-size:14px;overflow-wrap:anywhere}
.ask[hidden]{display:none}
.ask ul{display:grid;gap:6px;padding-left:18px}
.ask .acts{display:flex;flex-wrap:wrap;gap:10px}
.sw{display:flex;align-items:center;gap:10px;font-weight:600;cursor:pointer}
.sw input{appearance:none;flex:none;width:38px;height:22px;margin:0;border-radius:11px;background:var(--muted);position:relative;cursor:pointer;transition:background .15s}
.sw input::after{content:"";position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:var(--paper);transition:left .15s}
.sw input:checked{background:var(--forest)}
.sw input:checked::after{left:19px}
.sw input:focus-visible{outline:2px solid var(--forest);outline-offset:2px}
.sw input:disabled{opacity:.6}
.fwd{min-width:0;font-weight:400}.fwd span{overflow-wrap:anywhere}
.about{display:grid;gap:10px;justify-items:start;padding:2px 0 14px}
.about[hidden]{display:none}
.about p{white-space:pre-line;overflow-wrap:anywhere}
.ab form{display:grid;gap:8px;justify-items:start;width:100%;margin:0}.ab input[type=range]{width:100%;max-width:420px;height:28px;margin:0;accent-color:var(--forest);cursor:pointer}.ab .ends{display:flex;justify-content:space-between;width:100%;max-width:420px;margin-top:-6px;font-size:13px;color:var(--muted)}.ab a{color:var(--forest)}.ab #ab-line:empty{display:none}
.about ul{list-style:none;display:grid;gap:2px;font-size:14px}
.about ul a{color:var(--forest);overflow-wrap:anywhere}
.about label{display:grid;gap:4px;width:100%;font-size:13px;color:var(--muted)}
.dpa .url{max-width:420px}
.dpa label.sw{display:flex;color:var(--ink);font-size:14px}
.dpa .sw input{appearance:auto;width:auto;height:auto;background:none}
.dpa .sw input::after{content:none}
.about textarea{font:15px/1.5 var(--sans);color:var(--ink);background:var(--paper);border:1px solid var(--rule);border-radius:10px;padding:9px 12px;width:100%;resize:vertical}
.btns{display:flex;gap:8px;flex-wrap:wrap}
.money .about ul{list-style:disc;padding-left:18px}
.money input{width:5.5em;font:14px var(--sans);color:var(--ink);background:var(--paper);border:1px solid var(--rule);border-radius:8px;padding:1px 6px}
.money .btns{align-items:center}
.card.danger{border-color:var(--red)}
button.red{background:var(--red);border-color:var(--red);color:#fff}
button.red:hover{border-color:var(--red);filter:brightness(1.08)}
${PERSONAL_SOCIALS_CSS}${ACCOUNT_CALENDARS_CSS}/* a company under another (company-tree.ts): indented, the name column
   shorter by as much so the lists stay aligned, a └ to its parent */
.rows.cos li.d1{margin-left:20px;grid-template-columns:minmax(100px,220px) 1fr}
.rows.cos li.d2{margin-left:40px;grid-template-columns:minmax(80px,200px) 1fr}
.rows.cos li.d3{margin-left:60px;grid-template-columns:minmax(60px,180px) 1fr}
.rows.cos li.d1::before,.rows.cos li.d2::before,.rows.cos li.d3::before{content:"";position:absolute;left:-13px;top:-1px;width:8px;height:21px;border-left:1.5px solid var(--leaf-line);border-bottom:1.5px solid var(--leaf-line);border-bottom-left-radius:5px}
@media (max-width:640px){
  .wrap{padding:0 18px}
  .card{padding:4px 16px}
  .rows li{flex-wrap:wrap}
  .rows .end{flex:0 1 auto;white-space:normal;overflow-wrap:anywhere}
  .rows.cos li{grid-template-columns:1fr;gap:4px}
  .bin{top:0;right:-14px;width:44px;height:44px}
  .tg{top:0;left:-16px;width:35px;height:44px;padding-left:11px}
  .rows.cos li.d1,.rows.cos li.d2,.rows.cos li.d3{grid-template-columns:1fr}
  .rows.cos li.d1{margin-left:12px}
  .rows.cos li.d2{margin-left:24px}
  .rows.cos li.d3{margin-left:36px}
  .rows.cos li.d1::before,.rows.cos li.d2::before,.rows.cos li.d3::before{left:-9px;width:5px}
}
${ACCOUNT_NAV_CSS}${SITE_CHROME_CSS}${ALSO_CSS}${ROUTINES_CSS}${GET_PAID_CSS}${CONNECT_CSS}${SETUP_CARD_CSS}${EU_MARK_CSS}.rows .co .eu{margin-left:-2px}`;

/** A repo (a branch) */
const REPO_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-label="Repos" role="img"><circle cx="6" cy="5" r="2.2"/><circle cx="6" cy="19" r="2.2"/><circle cx="18" cy="7" r="2.2"/><path d="M6 7.2v9.6M18 9.2c0 4.8-12 3-12 7.6"/></svg>`;

/** Own domains (a globe) */
const DOMAIN_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z"/></svg>`;

/** A signed-in page: the menu, the body, the footer, the page's scripts. */
/** The signed-in person's name and picture, for the menu (account-nav.ts) */
export type Me = { id?: string; name?: string | null; image?: string | null } | null;

/** A signed-in page of its own (Get paid: get-paid.ts), with the site's footer */
export const signedInPage = (o: { title: string; brand: Brand; email: string; me?: Me; body: string; scripts?: string[]; approvals: number }): string => shell({ ...o, current: null });

function shell(o: { title: string; css?: string; brand: Brand; current: AccountPage | null; email: string; me?: Me; body: string; scripts?: string[]; approvals: number }): string {
  const t = brandTemplate(o.brand);
  const scripts = (o.scripts || []).filter(Boolean);
  return t`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(o.title)} — ${escapeHtml(brandText("Open Polsia", o.brand))}</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
<style>${DASHBOARD_CSS}${o.css || ""}</style>
</head>
<body>
${accountNav({ current: o.current, email: o.email, me: o.me || { name: null, image: null }, brand: o.brand, approvals: o.approvals })}
<main class="wrap">${o.body}</main>
${siteFooter(o.brand)}${scripts.length ? `
<script>${scripts.join("\n")}</script>` : ""}
</body>
</html>`;
}

/** The account's money when it needs the founder (billing-cycle.ts
 *  moneyLine: a declined card, or no credit left): one line to /billing. */
export type MoneyLine = { text: string; href: string; label: string };
function moneyLineHTML(l: MoneyLine | null | undefined): string {
  return l ? `<p class="notice warn">${escapeHtml(l.text)} <a href="${escapeHtml(l.href)}">${escapeHtml(l.label)}</a></p>` : "";
}

function lines(notice: string | null | undefined, terms: TermsNotice | null | undefined): string {
  return `${notice ? `<p class="notice">${escapeHtml(notice)}</p>` : ""}${terms ? termsLine(terms) : ""}`;
}

const ext = (host: string, cls = "") => `<a${cls ? ` class="${cls}"` : ""} href="https://${escapeHtml(host)}" target="_blank" rel="noopener">${escapeHtml(host)}</a>`;
/** A link to a full https address, shown without "https://" */
const extUrl = (url: string) => `<a href="${escapeHtml(url)}" target="_blank" rel="noopener">${escapeHtml(url.replace(/^https:\/\//, ""))}</a>`;
const domainPagePath = (c: { slug: string }, app: string) => companyPath(c, `domain?app=${encodeURIComponent(app)}`);

/** "renews 2027-03-01" (auto-renew on) or "ends 2027-03-01"; "" without a date */
const parkedWhen = (p: OverviewParked) => (p.ends ? `${p.renews ? "renews" : "ends"} ${escapeHtml(p.ends)}` : "");

/** The company's people as a small overlapping stack (a company with
 *  more than one; the first MAX_FACES, then +N); each one's title: name
 *  and email. */
const MAX_FACES = 5;
function people(c: OverviewCompany): string {
  if (c.people.length < 2) return "";
  const more = c.people.length - MAX_FACES;
  return `<span class="ppl">${c.people.slice(0, MAX_FACES).map((p) => avatar(p)).join("")}${more > 0 ? `<span class="more">+${more}</span>` : ""}</span>`;
}

/** One entry of a company's list on /dashboard: an app (the website too),
 *  a repo without an app, or a domain without an app (parked). key: what
 *  it shows (its order); repos: the small icons after it. */
type Entry = { key: string; kind: "app" | "repo" | "domain"; head: string; repos: OverviewRepo[]; cls?: string };

const newTab = (href: string) => (href.startsWith("/") ? "" : ' target="_blank" rel="noopener"');
/** A to Z by what is shown (code points, lower case: the same everywhere) */
const byText = (a: string, b: string) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0);
const link = (href: string, text: string, attrs = "") => `<a${attrs} href="${escapeHtml(href)}"${newTab(href)}>${escapeHtml(text)}</a>`;
const repoIcon = (r: OverviewRepo) => `<a class="ri" href="${escapeHtml(r.url)}" target="_blank" rel="noopener" title="${escapeHtml(r.name)}" aria-label="Repo ${escapeHtml(r.name)}">${REPO_ICON}</a>`;
const entryHtml = (e: Entry) => `<span${e.cls ? ` class="${e.cls}"` : ""}>${e.head}${e.repos.map(repoIcon).join("")}</span>`;

/** x of www.x */
const bare = (hostname: string) => hostname.replace(/^www\./, "");
/** Domains as shown: www.x and x together (two rows, or x sent on to www.x:
 *  its alias) as x; each live (to its live address, the main one first,
 *  else x before www.x) or pending */
function domainGroups(ds: OverviewDomain[]): { label: string; href: string | null; main: boolean }[] {
  const groups = new Map<string, OverviewDomain[]>();
  for (const d of ds) {
    const key = bare(d.hostname);
    groups.set(key, [...(groups.get(key) || []), d]);
  }
  return [...groups]
    .map(([key, ds]) => {
      const live = ds.filter((d) => d.live).sort((a, b) => Number(!!b.main) - Number(!!a.main) || a.hostname.length - b.hostname.length)[0];
      return { label: ds.length > 1 || ds.some((d) => d.alias === key) ? key : ds[0].hostname, href: live ? `https://${live.hostname}` : null, main: ds.some((d) => d.main) };
    })
    .sort((a, b) => byText(a.label, b.label));
}

/** Its apps, the website first once deployed (overview.ts site; else its address says "Not live yet") */
const appsOf = (c: OverviewCompany) => [...(c.site ? [c.site] : []), ...c.apps.filter((a) => a.name !== "site")];
const prodDomains = (c: OverviewCompany) => c.domains.filter((d) => d.env === "production");

/** A company's apps (the website first, once deployed), its repos without
 *  an app and its parked domains, as one list A to Z by what each shows,
 *  nothing twice.
 *  - An app with no own domain: its name, to its apps-domain address (only
 *    a preview: to the preview, dim). One domain (www.x and x count as
 *    one): the domain, to its live address (pending: dim, to where the app
 *    runs meanwhile). More: the name with a domain count that lists them
 *    on hover.
 *  - A domain of an app not listed: its own entry, dim, to the company's
 *    page.
 *  - A repo goes with its app (its folder's; else the app of its name, the
 *    company's slug or "site" the website's) as a small icon after it;
 *    else it is its own entry. */
function companyEntries(c: OverviewCompany): Entry[] {
  const apps = appsOf(c);
  const prod = prodDomains(c);
  const domainsOf = (app: string) => prod.filter((d) => d.app === app);
  const entries = new Map<string, Entry>();
  for (const a of apps) {
    const groups = domainGroups(domainsOf(a.name));
    const preview = a.live ? "" : ' class="dim" title="Preview"';
    let e: Entry;
    if (groups.length === 1) {
      const g = groups[0];
      e = { key: g.label, kind: "app", head: g.href ? link(g.href, g.label) : link(a.home, g.label, a.live ? ' class="dim" title="Pending"' : preview), repos: [] };
    } else if (!groups.length) e = { key: a.name, kind: "app", head: link(a.home, a.name, preview), repos: [] };
    else {
      // The app's main address when live, else another live one
      const first = groups.find((g) => g.href && g.main) || groups.find((g) => g.href);
      const list = groups.map((g) => (g.href ? link(g.href, g.label) : link(a.home, g.label, ' class="dim" title="Pending"'))).join("");
      e = {
        key: a.name,
        kind: "app",
        head: `${link(first?.href || a.home, a.name, first || a.live ? "" : preview)}<span class="dn" tabindex="0" aria-label="${groups.length} domains">${DOMAIN_ICON}${groups.length}<span class="pop">${list}</span></span>`,
        repos: []
      };
    }
    entries.set(a.name, e);
  }
  const extra: Entry[] = [];
  // Repos: with the app of their folder, else of their name
  const entryOf = (app: string | null | undefined) => (app ? entries.get(app) : undefined);
  for (const r of c.repos) {
    const e = entryOf(r.app) || entryOf(r.name) || (r.name === c.slug || r.name === "site" ? entries.get("site") : undefined);
    if (e) e.repos.push(r);
    else extra.push({ key: r.name, kind: "repo", cls: "rp", head: `${REPO_ICON}${link(r.url, r.name)}`, repos: [] });
  }
  // Domains of an app not listed: to the company's page, dim
  for (const app of new Set(prod.map((d) => d.app))) {
    if (entries.has(app)) continue;
    for (const g of domainGroups(domainsOf(app))) extra.push({ key: g.label, kind: "domain", head: `<a class="dim" href="${companyPath(c)}" title="No live app">${escapeHtml(g.label)}</a>`, repos: [] });
  }
  const parkedTo = c.role === "owner" ? companyPath(c, "domains") : companyPath(c);
  for (const p of c.parked) {
    extra.push({ key: p.domain, kind: "domain", head: `<a class="dim" href="${parkedTo}" title="Parked">${escapeHtml(p.domain)}</a>${p.ends ? ` <span class="to">${parkedWhen(p)}</span>` : ""}`, repos: [] });
  }
  // Nothing twice: a repo shown as an entry already goes with it as its
  // icon; anything else shown already isn't shown again
  const out = [...entries.values()];
  const seen = new Map(out.map((e) => [e.key.toLowerCase(), e]));
  for (const e of extra) {
    const same = seen.get(e.key.toLowerCase());
    if (!same) seen.set(e.key.toLowerCase(), e), out.push(e);
    else if (e.kind === "repo" && same.kind === "app") same.repos.push(...c.repos.filter((r) => r.name === e.key));
  }
  return out.sort((a, b) => byText(a.key, b.key));
}

const stroke = (d: string) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
/** Apps (four tiles), an arrow (turned down when open: .tg) */
const APPS_ICON = stroke(`<rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/>`);
const ARROW_ICON = stroke(`<path d="m9 5 7 7-7 7"/>`);
/** Visitors (an eye), forms sent (a sheet with lines), revenue (a line going up), cost (a card), a phone number (a handset) */
const VISITORS_ICON = stroke(`<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>`);
const FORMS_ICON = stroke(`<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 8h6M9 12h6M9 16h3"/>`);
const REVENUE_ICON = stroke(`<path d="M3 17l6-6 4 4 8-8M15 7h6v6"/>`);
const COST_ICON = stroke(`<rect x="3" y="5.5" width="18" height="13" rx="2"/><path d="M3 10h18"/>`);
const PHONE_ICON = stroke(
  `<path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8 9.8a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.7 2z"/>`
);
/** MCP calls a day (oldest first, the last today) as a 60x16 line, no
 *  labels: the numbers in the title. None, or all 0: nothing. */
export function sparkHtml(calls: number[] | undefined): string {
  if (!calls?.length || !calls.some((n) => n > 0)) return "";
  const max = Math.max(...calls);
  const step = calls.length > 1 ? 58 / (calls.length - 1) : 0;
  const pts = calls.map((n, i) => [+(1 + i * step).toFixed(1), +(15 - (Math.max(0, n) / max) * 14).toFixed(1)]);
  const [lx, ly] = pts[pts.length - 1];
  const total = calls.reduce((a, b) => a + b, 0);
  const title = `MCP calls, last ${calls.length} days: ${calls.map((n) => n.toLocaleString("en-US")).join(" · ")} (${total.toLocaleString("en-US")} in all)`;
  return `<span class="spark" title="${escapeHtml(title)}"><svg viewBox="0 0 60 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="${pts
    .map((p) => p.join(","))
    .join(" ")}"/><circle cx="${lx}" cy="${ly}" r="1.5" fill="currentColor" stroke="none"/></svg></span>`;
}

/** USD micros as cents (rounded) */
const cents = (micros: number) => Math.round(micros / 10_000);

/** This month's visitors, forms sent, revenue and cost, each above zero */
function monthItems(t: OverviewTraffic, money?: OverviewMoney): string[] {
  const items: string[] = [];
  if (t.visitors) {
    const arrow = t.trend === "up" ? `<span class="up">↑</span>` : t.trend === "down" ? `<span class="down">↓</span>` : "";
    const vs = t.trend ? `, ${t.trend} on the same days last month` : "";
    items.push(`<span title="Visitors this month${vs}">${VISITORS_ICON}${t.visitors.toLocaleString("en-US")}${arrow}</span>`);
  }
  if (t.signups) items.push(`<span title="Forms sent this month, log-ins and spam included">${FORMS_ICON}${t.signups.toLocaleString("en-US")}</span>`);
  for (const r of money?.revenue || []) if (r.amount > 0) items.push(`<span class="rev" title="Revenue this month">${REVENUE_ICON}${escapeHtml(moneyText(r.amount, r.currency))}</span>`);
  const cost = cents(money?.costMicros || 0);
  if (cost > 0) {
    const parts = (money?.costParts || []).filter((p) => cents(p.micros) > 0).map((p) => `${p.what} ${moneyText(cents(p.micros), "usd")}`);
    items.push(`<span title="${escapeHtml(`Cost this month${parts.length ? `: ${parts.join(" · ")}` : ""}`)}">${COST_ICON}${escapeHtml(moneyText(cost, "usd"))}</span>`);
  }
  return items;
}

/** A company's files (a folder) */
const FILES_ICON = stroke(`<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>`);
/** Done this week (a check), and done by routines (a loop) */
const DONE_ICON = stroke(`<path d="M5 12.5l4.5 4.5L19 7.5"/>`);
const ENGINE_ICON = stroke(`<path d="M20 12a8 8 0 1 1-2.3-5.7M20 4v4h-4"/>`);

/** Its stage, its one line and this week's momentum (company-context.ts),
 *  each only when there */
export function contextItems(x: OverviewCompany["context"]): string[] {
  if (!x) return [];
  const items: string[] = [];
  if (x.stage) items.push(`<span class="stage" title="Stage">${escapeHtml(x.stage)}</span>`);
  if (x.oneLiner) items.push(`<span class="line">${escapeHtml(x.oneLiner)}</span>`);
  if (x.team) items.push(`<span title="Done this week by you and your team">${DONE_ICON}${x.team}</span>`);
  if (x.engine) items.push(`<span title="Done this week by routines">${ENGINE_ICON}${x.engine}</span>`);
  return items;
}

/** One line under the company: its stage, one line and momentum (contextItems), its files (to their page; none or not read: not shown), its MCP calls this week (sparkHtml), this month's revenue and cost (the
 *  owner's), its phone numbers, its social accounts (the network's logo
 *  and the handle, else the account's name, each to its profile in a new
 *  tab; one to connect again dim). Only what is there: zero revenue, zero
 *  cost, no number, no account: not shown; nothing at all: no line. */
function extrasHtml(c: OverviewCompany): string {
  const items: string[] = contextItems(c.context);
  const f = c.files;
  if (f?.n) items.push(`<a href="${escapeHtml(f.url)}" target="_blank" rel="noopener" title="${f.n.toLocaleString("en-US")} file${f.n === 1 ? "" : "s"}">${FILES_ICON}${f.n.toLocaleString("en-US")}</a>`);
  const spark = sparkHtml(c.mcpCalls);
  if (spark) items.push(spark);
  items.push(...monthItems(c.traffic || {}, c.money));
  for (const p of c.phones || []) items.push(`<span title="Phone">${PHONE_ICON}${escapeHtml(p.text)}</span>`);
  for (const s of c.socials || []) {
    const cls = s.stale ? ' class="dim"' : "";
    const title = escapeHtml(s.stale ? `${s.label}: connect again` : s.label);
    const inner = `${networkIcon(s.network)}${escapeHtml(s.text)}`;
    items.push(
      s.url && /^https:\/\/[^\s"'<>]+$/.test(s.url)
        ? `<a${cls} href="${escapeHtml(s.url)}" target="_blank" rel="noopener" title="${title}">${inner}</a>`
        : `<span${cls} title="${title}">${inner}</span>`
    );
  }
  return items.length ? `<span class="soc">${items.join("")}</span>` : "";
}

/** The line of a closed company: the companies under it, and for it and
 *  them together what their rows show: domains, apps (the websites too),
 *  repos, phone numbers and this month's numbers. */
function totalsHtml(c: OverviewCompany, under: OverviewCompany[]): string {
  const all = [c, ...under];
  const sum = (of: (c: OverviewCompany) => number | undefined) => all.reduce((n, c) => n + (of(c) || 0), 0);
  const revenue = new Map<string, number>();
  const costs = new Map<string, number>();
  for (const { money } of all) {
    for (const r of money?.revenue || []) revenue.set(r.currency, (revenue.get(r.currency) || 0) + r.amount);
    for (const p of money?.costParts || []) costs.set(p.what, (costs.get(p.what) || 0) + p.micros);
  }
  const count = (icon: string, n: number, one: string) => (n ? `<span role="img" title="${n.toLocaleString("en-US")} ${one}${n === 1 ? "" : "s"}">${icon}${n.toLocaleString("en-US")}</span>` : "");
  const items = [
    `<span>${under.length} ${under.length === 1 ? "company" : "companies"}</span>`,
    count(DOMAIN_ICON, sum((c) => new Set(prodDomains(c).map((d) => `${d.app} ${bare(d.hostname)}`)).size + c.parked.length), "domain"),
    count(APPS_ICON, sum((c) => appsOf(c).length), "app"),
    count(REPO_ICON, sum((c) => c.repos.length), "repo"),
    count(PHONE_ICON, sum((c) => c.phones?.length), "phone number"),
    ...monthItems(
      { visitors: sum((c) => c.traffic?.visitors), signups: sum((c) => c.traffic?.signups) },
      {
        revenue: [...revenue].map(([currency, amount]) => ({ currency, amount })),
        costMicros: sum((c) => c.money?.costMicros),
        costParts: [...costs].map(([what, micros]) => ({ what, micros })).sort((a, b) => b.micros - a.micros)
      }
    )
  ];
  return `<span class="doms sum"><span class="soc">${items.join("")}</span></span>`;
}

const BIN_ICON = stroke(`<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5"/>`);
/** Delete ▾, for its owner only: in their AI (deleteCompany asks first, the trash keeps it 7 days) */
const bin = (c: OverviewCompany): string =>
  c.role === "owner" ? promptMenu({ message: `Delete my company ${c.name} (${c.slug}).`, label: `Delete ${c.name}`, summary: BIN_ICON, cls: "bin" }) : "";

const depthOf = (c: OverviewCompany) => Math.max(0, Math.min(3, Math.floor(Number(c.depth) || 0)));

/** A company's row on /dashboard: its name, role and people, then its
 *  one list (companyEntries) and its social accounts; under another
 *  company (depth 1 to 3): indented one step per level. With others under
 *  it (the deeper rows right after it): the arrow and its totals. */
function companyRow(c: OverviewCompany, i: number, list: OverviewCompany[]): string {
  const depth = depthOf(c);
  const end = list.findIndex((o, k) => k > i && depthOf(o) <= depth);
  const under = list.slice(i + 1, end < 0 ? undefined : end);
  const arrow = under.length
    ? `<button type="button" class="tg" hidden data-id="${escapeHtml(c.id)}" data-n="${under.length}" aria-expanded="true" aria-label="Companies under ${escapeHtml(c.name)}">${ARROW_ICON}</button>`
    : "";
  return `<li${depth ? ` class="d${depth}"` : ""}>${arrow}<span class="co"><a class="name" href="${companyPath(c)}">${escapeHtml(c.name)}</a>${euMark(c.eu)}${c.role !== "owner" ? `<span class="pill off">${escapeHtml(c.role)}</span>` : ""}${people(c)}</span><span class="doms">${companyEntries(c)
    .map(entryHtml)
    .join("")}${extrasHtml(c)}</span>${under.length ? totalsHtml(c, under) : ""}${bin(c)}</li>`;
}

/** The dashboard's Add to ▾: Claude (the connector link), Grok Bot (its guide; Grok is under Other)
 *  and every other AI (/agents); a menu like Turn on daily ideas' */
const addTo = (brand: Brand) =>
  `<details class="rt"><summary class="cta">Add to${CHEVRON}</summary><div class="menu"><a class="it" href="${escapeHtml(brandText(ADD_TO_CLAUDE_URL, brand))}" target="_blank" rel="noopener">Claude</a><a class="it" href="/grok-bot">Grok Bot</a><a class="it" href="/agents">Other</a></div></details>`;

/** An empty dashboard's way out for a founder who signed in with another
 *  address than the one their companies are on: Log out, then the sign-in
 *  page (with Google's account chooser). The same words for everyone: it
 *  never says whether another account exists. */
const otherAccount = `<form class="other" method="post" action="${SIGN_OUT_PATH}"><input type="hidden" name="then" value="${SIGN_OUT_THEN_SIGN_IN}"><span class="muted">Signed up with another email?</span><button type="submit">Use another account</button></form>`;

/** No passkey yet: add one early. One that still waits: the founder may not have added it (stepup.ts) */
function passkeyNotice(p: PasskeyLine | undefined): string {
  if (!p) return "";
  if ("none" in p) return `<p class="notice"><a href="/approvals/verify?next=%2Fapprovals%2Fpasskeys">Add a passkey</a>, so you can approve things later. It works ${p.none} after you add it, so nobody else in your browser can add one and approve at once.</p>`;
  return p.waiting.map((k) => `<form class="notice" method="post" action="/approvals/passkeys">Passkey added on ${escapeHtml(k.added)}. Not you? <button type="submit" name="remove" value="${escapeHtml(k.id)}">Remove it</button></form>`).join("");
}

/** /dashboard: every company of the founder's, one row each; none: the
 *  interview with their own AI (waiting: no company, team or AI yet;
 *  first-run.ts), their open invites, or
 *  nothing to start (passing: told to go back where they came from), else the
 *  signed-in address and Get started; and Use another account. */
export function dashboardHTML(i: { email: string; me?: Me; companies: OverviewCompany[]; /** Companies that wait for the person's word about their AI (ai-confirm.ts toAsk) */ confirmAI?: ToConfirm[]; /** A declined card or no credit left (billing-cycle.ts moneyLine) */ money?: MoneyLine | null; notice?: string | null; terms?: TermsNotice | null; brand?: Brand; routines?: RoutinesButton; loose?: { domain: string; ends: string | null }[]; approvals: number; passkey?: PasskeyLine; waiting?: (WaitlistView & { lang: Lang }) | null; invites?: DashboardInvite[]; passing?: boolean; /** Their one next step (founder-step.ts), and the company it is about */ step?: StepId | null; stepCompany?: string | null; /** Get paid (get-paid.ts): the country Stripe's form opens for; head: its button in the head (not when the Next line has it) */ getPaid?: { country: PayCountry | null; head: boolean; /** the form becomes their Stripe for all companies they run alone */ forAll?: boolean } }): string {
  const brand = i.brand || DEFAULT_BRAND;
  const n = i.companies.length;
  // Bought for a company that was deleted: nowhere else to see
  const loose = i.loose?.length
    ? `<div class="card loose"><h2>Domains without a company</h2><ul class="rows">${i.loose
        .map((d) => `<li><span class="name">${escapeHtml(d.domain)}</span><span class="end">${d.ends ? `ends ${escapeHtml(d.ends)}` : ""}</span></li>`)
        .join("")}</ul><p class="hint">To keep one, ask your AI for its transfer code.</p></div>`
    : "";
  const passkey = passkeyNotice(i.passkey);
  // With more than one company of their own: which one it is about, also to their AI
  const owned = i.companies.filter((c) => c.role === "owner");
  const about = owned.length > 1 ? owned.find((c) => c.id === i.stepCompany)?.name : undefined;
  const one = forCompany(stepOfId(i.step), about);
  const step = one?.next && about ? { ...one, next: `${about}: ${one.next}` } : one;
  // Get paid's own step: its line says when Stripe isn't in their country
  const paid = !!step?.button && "href" in step.button && step.button.href === GET_PAID_PATH;
  // (its country line above it, as above the head's button)
  const next = (paid && i.getPaid ? getPaidLines(i.getPaid.country, i.getPaid.forAll) : "") + nextLine(step, i.routines, brand, i.step);
  // Without a company: their AI goes on with it (the first message, the company); without an AI: Get started
  const toAI = !!next && !!step?.button && "say" in step.button;
  const who = `<span class="muted">Signed in as <strong>${escapeHtml(i.email)}</strong>.</span>${otherAccount}`;
  const body = n
    ? `${lines(i.notice, i.terms)}${confirmLines(i.confirmAI ?? [])}${moneyLineHTML(i.money)}${passkey}<div class="head"><h1>Companies<small>${n}</small></h1><div class="acts">${i.getPaid?.head ? GET_PAID_BUTTON : ""}${i.routines ? routinesButton(i.routines, brand) : ""}${addTo(brand)}</div>${i.getPaid?.head ? getPaidLines(i.getPaid.country, i.getPaid.forAll) : ""}</div>
${ROUTINES_LINE}${next}<div class="card" data-me="${escapeHtml(i.me?.id || "")}">${i.companies.some(depthOf) ? `<script>${TREE_SCRIPT}</script>` : ""}<ul class="rows cos">${i.companies.map(companyRow).join("")}</ul></div>${loose}`
    : i.waiting
    ? `${lines(i.notice, i.terms)}${i.passkey && "waiting" in i.passkey ? passkey : ""}${interviewCard(i.waiting.lang, brand.name)}
<div class="empty">${who}</div>${loose}`
    : i.invites?.length || i.passing
    ? `${lines(i.notice, i.terms)}${i.passkey && "waiting" in i.passkey ? passkey : ""}<h1>Companies</h1>
<div class="empty">${(i.invites ?? [])
        .map((v) => {
          const what = `<span>${v.by ? `${escapeHtml(v.by)} invites you` : "You're invited"} to ${v.role === "owner" ? "take over" : "join"} <strong>${escapeHtml(v.company)}</strong>${v.role === "admin" ? " as an admin" : ""}.`;
          return v.role === "member"
            ? `${what}</span><a class="cta big" href="/invite/${escapeHtml(v.id)}">Open the invite</a>`
            : `${what} Open the link in our email to <strong>${escapeHtml(i.email)}</strong>.</span><form class="other" method="post" action="/invite/${escapeHtml(v.id)}"><button type="submit" name="intent" value="send-again">Send it again</button></form>`;
        })
        .join("")}${who}</div>${loose}`
    : `${lines(i.notice, i.terms)}${i.passkey && "waiting" in i.passkey ? passkey : ""}<h1>Companies</h1>
<div class="empty"><span class="muted">No companies for <strong>${escapeHtml(i.email)}</strong>.</span>${toAI ? `${ROUTINES_LINE}${next}` : `<a class="cta big" href="/start">Get started</a>`}${otherAccount}</div>${loose}`;
  return shell({ title: "Companies", brand, current: "companies", email: i.email, me: i.me, body, scripts: [i.terms ? TERMS_SCRIPT : "", n || toAI ? ROUTINES_SCRIPT : ""], approvals: i.approvals });
}

/** The company page's Secrets card (CompanyDO.secretsCard): names and
 *  levels ("account", "company", "app:<name>"), never a value */
export type SecretsCardView = { secrets: { name: string; level: string; apps: string[]; /** When it was set through an open link (mcp-secret.ts) */ byLink?: string }[]; /** Open links that wait */ openLinks?: { name: string; level: string; expiresAt: string }[]; owner: boolean; accountOn: boolean; shared: boolean };

const levelLabel = (l: string) => (l.startsWith("app:") ? `App ${l.slice(4)}` : l === "account" ? "Account" : "Company");

function secretsCard(companyId: string, v: SecretsCardView): string {
  const rows = v.secrets
    .map((s) => `<li><span class="name">${escapeHtml(s.name)}</span><span class="end">${s.byLink ? `By open link ${escapeHtml(s.byLink.slice(0, 10))}${s.apps.length ? " · " : ""}` : ""}${s.apps.length ? escapeHtml(s.apps.join(", ")) : ""}<span class="pill off">${escapeHtml(levelLabel(s.level))}</span></span></li>`)
    .join("");
  const waiting = (v.openLinks ?? [])
    .map((l) => `<li><span class="name">${escapeHtml(l.name)}</span><span class="end">Open link until ${escapeHtml(l.expiresAt.slice(5, 16).replace("T", " "))} UTC${l.level === "company" ? "" : `<span class="pill off">${escapeHtml(levelLabel(l.level))}</span>`}<button type="button" data-name="${escapeHtml(l.name)}" data-level="${escapeHtml(l.level)}" onclick="cancelSecretLink(this)">Cancel</button></span></li>`)
    .join("");
  const account =
    v.owner && v.shared
      ? `<li><span class="name">Account secrets here</span><span class="end"><span class="pill${v.accountOn ? "" : " off"}">${v.accountOn ? "On" : "Off"}</span><button type="button" data-on="${v.accountOn ? "" : "1"}" onclick="accountSecrets(this)">${v.accountOn ? "Turn off" : "Turn on"}</button></span></li>`
      : "";
  return `<div class="card" id="secrets" data-company="${escapeHtml(companyId)}"><h2>Secrets</h2><ul class="rows">${rows + waiting || `<li><span class="muted">None yet.</span></li>`}${account}</ul></div>`;
}

/** The switch "Only use providers with a data processing agreement" (customer-data.ts), for
 *  the owner and admins: on or off, what it turns off, who confirmed their AI.
 *  confirm: the viewer's own connections still to confirm (ai-confirm.ts). repos: it has Git repos, whose links made
 *  before stay (we don't cut them unasked: they may be in people's work). */
function customerDataSwitch(companyId: string, v: CustomerDataCardView, confirm = "", repos = false, owner = false): string {
  const ask = v.waits ? `<div class="ask"><p>${escapeHtml(DPA_WAITS_ASK)}</p>${owner ? `<div class="acts"><button type="button" onclick="customerDataAllow(this)">Allow email and sign-in</button></div>` : ""}</div>` : "";
  const off = v.off.length ? `<p class="hint">${v.on ? "Turned off now" : "Turning this on turns off"}:</p><ul class="hint offs">${v.off.map((o) => `<li>${escapeHtml(o)}</li>`).join("")}</ul>` : "";
  const who = v.on
    ? v.attested.length
      ? v.attested.map((a) => `<li><span class="name">${escapeHtml(a.email || "someone who left")}</span><span class="end">${escapeHtml(a.client || "AI app")} · ${escapeHtml(a.at.slice(0, 10))}, until ${escapeHtml(a.until.slice(0, 10))}</span></li>`).join("")
      : `<li><span class="muted">No AI can work here yet: each person confirms that their AI account has a DPA with the company. We ask it when they connect one, and on their dashboard for one already connected.</span></li>`
    : "";
  return `<section id="customer-data" data-company="${escapeHtml(companyId)}"><div class="act"><label class="sw"><input type="checkbox" role="switch" aria-describedby="customer-data-line"${v.on ? " checked" : ""} onchange="customerData(this)">${escapeHtml(CUSTOMER_DATA_LABEL)}</label><span class="hint" id="customer-data-line">${escapeHtml(v.waits ? CUSTOMER_DATA_WAITS_HINT : CUSTOMER_DATA_HINT)}</span></div>${confirm}${ask}${off}${v.on && repos ? `<p class="hint">Clone links to its repos made earlier work until they end (at most 30 days; links to push, 24 hours). To stop them now: "Revoke all links" on the repo's page.</p>` : ""}${who ? `<ul class="rows">${who}</ul>` : ""}</section>`;
}

/** Why a trust lets nobody in now (claude-org.ts Paused) */
const PAUSED_PILL: Record<Paused, string> = { gone: "Paused: turn it on again", late: "Paused until we've checked your DNS again", off: "Paused by us for now" };

/** "Let your Claude team in automatically" (claude-org.ts), for the owner and
 *  admins: what is on, who joined by it, who is kept out; the owner turns it
 *  on (then /approvals asks for their passkey). Plain forms (auto-connect-page.ts).
 *  With it, the switch "Only our organisation's AI" (ai-access.ts): the owner
 *  turns it on while a trust lets people in (their passkey too); the owner or
 *  an admin turns it off. */
function autoConnectCard(companyId: string, v: AutoConnectView, owner: boolean, docs: boolean): string {
  const esc = escapeHtml;
  const action = `/api/company/${encodeURIComponent(companyId)}/auto-connect`;
  const button = (name: string, value: string, label: string) => `<form method="post" action="${action}"><button name="${name}" value="${esc(value)}">${label}</button></form>`;
  const on = v.trusts
    .map((t) => `<li><span class="name" title="${esc(t.issuer)}">${esc(t.domain)} <span class="muted">${esc(t.issuer.slice(t.issuer.lastIndexOf("/") + 1))}</span></span><span class="end"><span class="pill${t.paused ? " off" : ""}">${t.paused ? esc(PAUSED_PILL[t.paused]) : "On"}</span>${button("off", t.id, "Turn off")}</span></li>`)
    .join("");
  const joined = v.joined.map((p) => `<li><span class="name">${esc(p.email)}</span><span class="end">joined ${esc(p.since.slice(0, 10))}</span></li>`).join("");
  const live = v.trusts.some((t) => !t.paused);
  const managed =
    v.managed || (owner && live)
      ? `<form class="act" method="post" action="${action}"><input type="hidden" name="managed" value="${v.managed ? "off" : "on"}"><label class="sw"><input type="checkbox" role="switch" aria-describedby="ai-access-line"${v.managed ? " checked" : v.sharing ? " disabled" : ""} onchange="this.form.submit()">${esc(AI_ACCESS_LABEL)}</label><span class="hint" id="ai-access-line">${
          v.managed && !live ? "On, but no Claude organisation lets anyone in now: no AI reaches this company." : !v.managed && v.sharing ? esc(SHARING_FIRST) : "Every other AI connection, your own too, is refused here and doesn't see this company in its list."
        }</span></form>`
      : "";
  const blocked = v.trusts.length && v.available ? v.blocked.map((e) => `<li><span class="name muted">${esc(e)}</span><span class="end">removed ${button("back", e, "Let back in")}</span></li>`).join("") : "";
  const form = !owner || !v.available
    ? ""
    : `<form class="about dpa" method="post" action="${action}"><label>Issuer URL from Claude<input class="url" name="issuer" required maxlength="300" placeholder="https://identity.anthropic.com/issuers/…" autocomplete="off"></label><label>Addresses at<input class="url" name="domain" required maxlength="190" placeholder="example.com" autocomplete="off" list="claude-team-domains"${v.domains.length === 1 ? ` value="${esc(v.domains[0])}"` : ""}><datalist id="claude-team-domains">${v.domains.map((d) => `<option value="${esc(d)}"></option>`).join("")}</datalist></label><button type="submit">Turn on</button>${docs ? ` <a href="/docs#claude-team">How</a>` : ""}</form>`;
  // Off: folded, since most companies aren't on Claude Team or Enterprise
  if (form && !v.trusts.length && !v.managed) return `<div class="card" id="claude-team"><details class="fold"><summary><h2>Let your Claude team in automatically</h2><span class="muted">For Claude Team and Enterprise</span></summary>${joined ? `<ul class="rows">${joined}</ul>` : ""}${form}</details></div>`;
  return `<div class="card" id="claude-team"><h2>Let your Claude team in automatically</h2>${managed}${on || joined || blocked ? `<ul class="rows">${on}${joined}${blocked}</ul>` : ""}${v.trusts.length && form ? `<details><summary class="muted">Add another, or turn one on again</summary>${form}</details>` : form}</div>`;
}

/** Its card: the state on a phone, and the form */
const DPA_CSS = `
#dpa .rows li{flex-wrap:wrap}#dpa .end{flex:0 1 auto;flex-wrap:wrap;white-space:normal}
#dpa .form{padding:10px 0 16px}#dpa .form .yes{margin:14px 0}#dpa .form .acts{margin:0}`;

/** The DPA accepted for the company (company-dpa.ts): its state and the
 *  copy for everyone in the team; the form for the owner and admins. */
function dpaCard(company: { id: string; slug: string }, last: DpaAcceptance | null, old: boolean, admin: boolean, ownerEmail: string | null, saved: DpaDetails | null): string {
  const esc = escapeHtml;
  const state = last
    ? `<li><span class="name">${esc(last.legalName)}</span><span class="end">${esc(last.acceptedAt.slice(0, 10))}${last.acceptedBy ? `, ${esc(last.acceptedBy)}` : ""}${old ? ` <span class="pill off">New version</span>` : ""} <a href="${dpaPath(company)}">Copy</a></span></li>`
    : "";
  // Not accepted yet: the company's saved details, for the owner to look over
  const filled = last ?? saved;
  if (!admin) return last ? `<div class="card" id="dpa"><h2>${DPA_LABEL}</h2><ul class="rows">${state}</ul></div>` : "";
  const f = (name: string, label: string, value: string, extra: string, half = false) =>
    `<label class="f${half ? " half" : ""}">${label}<input name="${name}" value="${esc(value)}"${extra}></label>`;
  const form = `<form class="form" method="post" onsubmit="return dpaAccept(this)"><div class="grid">${f("legalName", "Legal name", filled?.legalName ?? "", ' required maxlength="200" oninput="dpaName(this)" autocomplete="organization"', true)}${f("regNo", "Registration number", filled?.regNo ?? "", ' required maxlength="60"', true)}${f(
    "address",
    "Address",
    filled?.address ?? "",
    ' required maxlength="300" autocomplete="street-address"'
  )}${f("contactEmail", "Privacy contact", last?.contactEmail ?? "", ` type="email" maxlength="254" placeholder="${esc(ownerEmail || "the owner's email")}"`)}</div><label class="yes"><input type="checkbox" name="accept" required>I accept the <a href="/dpa" target="_blank">DPA</a> on behalf of&nbsp;<span id="dpa-name">${esc(filled?.legalName || "the business")}</span></label><div class="acts"><button type="submit">Accept</button></div></form>`;
  return `<div class="card" id="dpa" data-company="${esc(company.id)}"><h2>${DPA_LABEL}</h2><ul class="rows">${state}</ul>${
    last && !old ? `<details><summary class="muted">Change</summary>${form}</details>` : form
  }</div>`;
}

/** An EU company's block of AI and phone outside the EU (outside-eu.ts): the
 *  whole setting. Everyone in the team sees the state; the owner's switch asks
 *  first when turned on, with what stops in this company (stops; null: not
 *  known just now). */
export interface OutsideEuView {
  blocked: boolean;
  /** Not by a choice: they wait for the owner's yes (outside-eu.ts) */
  waits?: boolean;
  stops?: OutsideEuStops | null;
  /** Its phone is still off by the rule before the block (outside-eu-switch.ts phoneStillOff) */
  phoneOff?: boolean;
  /** The owner's passkey isn't there or not ready (stepup.ts); undefined: not known just now */
  passkey?: PasskeyFirst;
}
/** ... that couldn't be read: said, with no switch to press */
export type OutsideEuShown = OutsideEuView | "unread";
/** For the companies whose phone the rule before the block paused (they were told "Allow" starts it) */
export const PHONE_STILL_OFF = "Your company's phone is off. To turn it on, ask your AI: \"Turn on our phone.\"";
const listed = (names: string[], most = 5) => escapeHtml(names.length > most ? `${names.slice(0, most).join(", ")} and ${names.length - most} more` : names.join(", "));
/** The card "Stricter privacy": the two switches that are off by default,
 *  each with its own rules on who changes it and its own anchor
 *  (#customer-data, #outside-eu: old links). Someone who sees neither: no card */
const stricterPrivacyCard = (switches: string): string => (switches ? `<div class="card" id="stricter-privacy"><h2>${STRICTER_PRIVACY}</h2>${switches}</div>` : "");
function outsideEuSwitch(companyId: string, v: OutsideEuShown, owner: boolean): string {
  if (v === "unread")
    return `<section id="${OUTSIDE_EU_CARD}"><div class="act"><b>${escapeHtml(OUTSIDE_EU_SWITCH)}</b><span class="hint" role="status">We couldn't read just now whether this is on. Reload the page to see.</span></div></section>`;
  if (v.waits)
    return `<section id="${OUTSIDE_EU_CARD}" data-company="${escapeHtml(companyId)}"><div class="act"><b>${escapeHtml(OUTSIDE_EU_WAITS)}</b><span class="hint">${escapeHtml(OUTSIDE_EU_WAITS_HINT)}${owner ? "" : " Only the owner changes this."}</span>${owner ? `<div class="acts"><button type="button" onclick="outsideEuSet(false)">Turn on AI and phone</button></div>` : ""}<span class="hint" id="outside-eu-say" role="status"></span></div></section>`;
  const n = v.stops?.numbers.length ?? 0;
  const own = v.stops?.own ?? [];
  const ai = (v.stops?.ai ?? []).filter((x) => !own.includes(x));
  const stops = !v.stops
    ? ["We couldn't read just now which apps and numbers this stops."]
    : [
        n ? `<b>${listed(v.stops.numbers)}</b>: calls, texts and WhatsApp stop, also planned ones, and a call going on now is cut off. Callers hear that ${n > 1 ? "these numbers aren't" : "this number isn't"} taking calls. You keep ${n > 1 ? "them, and their monthly fees go" : "it, and its monthly fee goes"} on.` : "",
        ai.length ? `<b>${listed(ai)}</b>: the AI in ${ai.length > 1 ? "these apps" : "this app"} stops answering.` : "",
        own.length ? `<b>${listed(own)}</b>: our AI models stop. What ${own.length > 1 ? "these apps do" : "this app does"} with your own key goes on.` : "",
        v.stops.meet.length ? `<b>${listed(v.stops.meet)}</b>: video calls go on, without live captions, written-out recordings and summaries.` : ""
      ].filter(Boolean);
  const ask =
    owner && !v.blocked
      ? `<div id="outside-eu-ask" class="ask" hidden>${stops.length ? `<p>This stops:</p><ul>${stops.map((x) => `<li>${x}</li>`).join("")}</ul>` : ""}<p>What these services already have isn't deleted. Email and the AI app you use yourself go on, also outside the EU. Turning the block off again takes your passkey${!v.passkey ? "." : "none" in v.passkey ? `. <b>You have none yet: a new one works ${escapeHtml(v.passkey.none)} after you add it.</b>` : `. <b>Yours works from ${escapeHtml(v.passkey.from)}.</b>`}</p><div class="acts"><button type="button" onclick="outsideEuSet(true)">Block them</button><button type="button" class="sec" onclick="outsideEuAsk(false)">Cancel</button></div></div>`
      : "";
  return `<section id="${OUTSIDE_EU_CARD}" data-company="${escapeHtml(companyId)}"><div class="act"><label class="sw"><input type="checkbox" role="switch" aria-describedby="outside-eu-line"${v.blocked ? " checked" : ""}${owner ? ` onchange="${v.blocked ? "outsideEuSet(false)" : "outsideEuAsk(this.checked)"}"` : " disabled"} autocomplete="off">${escapeHtml(OUTSIDE_EU_SWITCH)}</label><span class="hint" id="outside-eu-line">${escapeHtml(OUTSIDE_EU_HINT)}${owner ? "" : " Only the owner changes this."}</span>${v.phoneOff ? `<span class="hint">${escapeHtml(PHONE_STILL_OFF)}</span>` : ""}${ask}<span class="hint" id="outside-eu-say" role="status"></span></div></section>`;
}
/** ask: the switch turned on shows what stops first; nothing is changed until
 *  "Block them". set(false): the passkey here (passkey-client.ts), else its page. */
const OUTSIDE_EU_SCRIPT = `${PASSKEY_HERE_SCRIPT}
function outsideEuBox() { return document.querySelector('#${OUTSIDE_EU_CARD} .sw input, #${OUTSIDE_EU_CARD} button'); }
function outsideEuAsk(on) {
  document.getElementById('outside-eu-ask').hidden = !on;
  outsideEuBox().checked = on;
}
function outsideEuSet(block, retried) {
  var card = document.getElementById('${OUTSIDE_EU_CARD}'), box = outsideEuBox(), say = document.getElementById('outside-eu-say');
  var no = function(t) { box.checked = !block; box.disabled = false; if (block) outsideEuAsk(false); say.textContent = t; };
  box.disabled = true;
  say.textContent = '';
  fetch('/api/company/' + encodeURIComponent(card.getAttribute('data-company')) + '/outside-eu', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ block: block }) })
    .then(function(r) { return r.json(); })
    .then(function(d) {
      if (d && d.ok) { location.reload(); return; }
      if (d && d.verify) {
        if (retried) { location.href = d.verify; return; }
        return passkeyHere(d.purpose).then(function() { outsideEuSet(block, true); }, function() { location.href = d.verify; });
      }
      no((d && d.error) || 'Nothing changed. Try again.');
    })
    .catch(function() { no('Not known if it changed. Reload the page to see.'); });
}`;

/** "Agents buying in other apps" on /account (agent-mandate.ts): one
 *  mandate per person, for every company they pay for. monthMaxCents: the
 *  monthly most (EUR cents), null: off; card: the saved one, null: none;
 *  covered: on, and for that card; spent: this month per company that called. */
export interface AgentsBuyingView {
  monthMaxCents: number | null;
  card: string | null;
  covered: boolean;
  spent: { name: string; eurCents: number }[];
  /** What the last click did (?agents=, a key of AGENTS_SAYS) */
  said?: string | null;
  /** From useApp's 402 link: its AI waits to try again */
  viaApp?: boolean;
}

/** What a click there came to, in fixed words (pages/agents-buying.ts) */
export const AGENTS_SAYS = {
  on: "Saved.",
  off: "Agents buying is off.",
  card: "Save a card on Billing first. Nothing changed.",
  changed: "It is off, or your saved card changed. Nothing changed: load this page again.",
  amount: `A whole amount from €${MANDATE.minCents / 100} to €${MANDATE.maxCents / 100}. Nothing changed.`,
  retry: "Not saved: try again in a moment.",
  soon: "Agents buying isn't available yet. Nothing changed.",
  unknown: "Unknown action. Nothing changed."
} as const;

/** The consent line as it is stored (mandateText), its amount following the
 *  slider. What is posted is the amount the line says (the hidden eur; without
 *  scripts the slider changes neither). On: letting the slider go saves it
 *  (AGENTS_SCRIPT). Off, or on for another card: only Allow gives it. */
function agentsBuyingCard(v: AgentsBuyingView, brand: Brand): string {
  const on = v.monthMaxCents !== null;
  // (an old most below the least stays as it is while it pays)
  const cents = v.covered ? v.monthMaxCents! : Math.max(v.monthMaxCents ?? MANDATE.defaultCents, MANDATE.minCents);
  const eur = eurText(cents);
  const [before, after] = mandateText(brand, cents).split(`€${eur}`);
  const said = v.said && Object.hasOwn(AGENTS_SAYS, v.said) ? (v.said as keyof typeof AGENTS_SAYS) : null;
  // (the state as it is, not as the link says)
  const line = said && !(said === "on" && !v.covered) && !(said === "off" && on) ? (said === "on" && v.viaApp ? "On. Your AI can try again." : AGENTS_SAYS[said]) : "";
  const state = !v.card
    ? `<span class="hint">${on ? "No saved card, so nothing is bought. " : ""}<a href="/billing">Add a card on Billing</a> first.</span>`
    : on && !v.covered
      ? `<span class="hint">Your saved card changed (${escapeHtml(v.card)}), so nothing is bought. Allow it again for this card.</span>`
      : `<span class="hint">${on ? "On" : "Off"} · ${escapeHtml(v.card)}</span>`;
  const spent = v.spent.length ? `<span class="hint">This month: ${v.spent.map((s) => `${escapeHtml(s.name)} €${escapeHtml(eurText(s.eurCents))}`).join(" · ")}</span>` : "";
  const via = v.viaApp ? `<input type="hidden" name="via" value="app">` : "";
  return `<div class="card" id="agents-buying"><h2>Agents buying</h2><div class="about ab"><form method="post" action="${AGENTS_BUYING_PATH}" id="ab-form"><input type="hidden" name="op" value="${v.covered ? "change" : "on"}">${via}<p id="ab-text">${escapeHtml(before)}€<b id="ab-eur">${escapeHtml(eur)}</b>${escapeHtml(after)}</p><input type="hidden" name="eur" value="${escapeHtml(eur)}" autocomplete="off"><input type="range" min="${MANDATE.minCents / 100}" max="${MANDATE.maxCents / 100}" step="5" value="${Math.round(cents / 100)}" autocomplete="off" aria-label="Most a month, in euros" aria-valuetext="€${escapeHtml(eur)} a month" oninput="abShow(this)"${v.covered ? ' onchange="abSave(this)"' : ""}><span class="ends" aria-hidden="true"><span>€${MANDATE.minCents / 100}</span><span>€${MANDATE.maxCents / 100}</span></span>${
    v.covered ? "" : `<button type="submit"${v.card ? "" : " disabled"}>Allow</button>`
  }</form>${on ? `<form method="post" action="${AGENTS_BUYING_PATH}"><input type="hidden" name="op" value="off">${via}<button type="submit">Turn off</button></form>` : ""}${state}<span class="hint" id="ab-line" role="status">${escapeHtml(line)}</span>${spent}</div></div>`;
}
/** abShow: the line's amount while dragging. abSave: let go (or a key
 *  pressed) while it is on: saved, one at a time, the newest last; a
 *  refusal puts the last saved amount back. */
const AGENTS_SCRIPT = `var abWant = null, abBusy = false;
function abShow(i, eur) {
  var n = eur || i.value;
  document.getElementById("ab-eur").textContent = i.form.elements.eur.value = n;
  i.setAttribute("aria-valuetext", "\\u20ac" + n + " a month");
}
async function abSave(i) {
  abWant = i.value;
  if (abBusy) return;
  abBusy = true;
  var line = document.getElementById("ab-line"), kept = i.dataset.kept || i.form.elements.eur.defaultValue, say = "";
  while (abWant !== null) {
    var eur = abWant, body = new URLSearchParams(new FormData(i.form));
    abWant = null;
    body.set("eur", eur);
    line.textContent = "Saving\\u2026";
    try {
      var r = await fetch(i.form.getAttribute("action"), { method: "POST", headers: { Accept: "application/json" }, body: body, keepalive: true });
      var o = await r.json();
      say = r.ok ? "Saved." : o.error || "Not saved: try again.";
      if (r.ok) kept = i.dataset.kept = eur;
    } catch (e) { say = "Not saved: try again."; }
  }
  if (say !== "Saved.") { i.value = kept; abShow(i, kept); }
  line.textContent = say;
  abBusy = false;
}`;

const appLabel = (d: OverviewDomain) => `${d.app === "site" ? "website" : escapeHtml(d.app)}${d.env === "preview" ? ", preview" : ""}`;

/** Who joined by auto-connect: their own social accounts wait for their yes (social/join-share.ts) */
const heldSocialsHTML = (companyId: string, company: string, networks: string[]): string =>
  `<form class="notice" id="my-socials" method="post" action="/api/company/${encodeURIComponent(companyId)}/my-socials">${escapeHtml(company)} can't use the social accounts you connected to your account (${escapeHtml(networks.join(", "))}). If you share them, it can use them and any you connect later in full, and so can the other people in it, until you disconnect them or leave. <button class="cta sm">Share them</button></form>`;

/** Others are in the company and they didn't say yet: their own accounts' comments and messages in its inbox (social/inbox-share.ts) */
const shareAskHTML = (companyId: string, company: string, accounts: string[]): string =>
  `<form class="notice" id="share-socials" method="post" action="/api/account/socials"><input type="hidden" name="company" value="${escapeHtml(companyId)}"><input type="hidden" name="from" value="company">Share the comments and messages of your own ${escapeHtml(accounts.join(", "))} with ${escapeHtml(company)}'s inbox? Everyone in it, and their AIs, can read them then. An answer goes out only on your own yes, as an admin or the owner there.${accounts.some((a) => a.startsWith("X")) ? ` ${xSharePriceLine()}` : ""} <button class="cta sm" name="share" value="on">Share</button> <button class="sec sm" name="share" value="off">No</button></form>`;

/** /dashboard/<company>: its addresses, live apps and domain pages.
 *  mail: what came back for its email (mail-numbers.ts), hidden when empty.
 *  forward: its email also goes to the owner's own mailbox, for the owner.
 *  Settings for admins and the owner (the domain page's role, worker.ts);
 *  the domains bought here for the owner (domain-sales-routes.ts). */
export function companyPageHTML(i: { email: string; me?: Me; company: OverviewCompany; /** Networks of theirs it can't use until their yes (social/join-share.ts) */ heldSocial?: string[]; /** Accounts of theirs to ask about (social/inbox-share.ts) */ shareAsk?: string[]; /** Their calendar, to ask about (calendar/calendar-share.ts) */ calendarAsk?: CompanyCalendar | null; notice?: string | null; terms?: TermsNotice | null; brand?: Brand; secrets?: SecretsCardView | null; team?: TeamCardView | null; autoConnect?: AutoConnectView | null; autoConnectDocs?: boolean; pay?: "may" | "pays" | null; mail?: string; forward?: { on: boolean; to: string; waits?: boolean } | null; /** Its rules to other addresses, while it holds customer data (mail-routes.ts) */ forwardRules?: { on: boolean; rules: { address: string; to: string; confirmed: boolean }[] } | null; /** "Show revenue publicly" (revenue-public.ts) */ revenue?: RevenueCardView | null; customerData?: CustomerDataCardView | null; /** The viewer's AI connections still to confirm here (ai-confirm.ts) */ confirmAI?: ToConfirm | null; /** An EU company's block of services outside the EU (outside-eu.ts) */ outsideEu?: OutsideEuShown | null; dpa?: { last: DpaAcceptance | null; changed: boolean; /** The company's own saved details, for the owner only: fill in the form */ saved?: DpaDetails | null } | null; ownerEmail?: string | null; approvals: number; /** Its one next step (founder-step.ts), the owner's */ step?: StepId | null; routines?: RoutinesButton; /** Its setup plan (setup-plan.ts planFor), the owner's; null: not read in time */ setup?: { rows: PlanRow[]; hidden: Record<string, string> } | null }): string {
  const brand = i.brand || DEFAULT_BRAND;
  const c = i.company;
  // (orders without Stripe: the way to Stripe for a business in another country stays, as on the list)
  const elsewhere = `<a href="${GET_PAID_PATH}?company=${encodeURIComponent(c.id)}&amp;pick=1">Business in another country?</a>`;
  // The Setup card (setup-card.ts) takes the Next line's place; a step that
  // guards the plan stays above it. The plan not read in time: the Next line
  const plan = c.role === "owner" && i.setup ? i.setup : null;
  const card = plan ? setupCard({ company: c, rows: plan.rows, hidden: plan.hidden, routines: i.routines, controls: { orders: `<span class="gpc">${elsewhere}</span>` } }, brand) : "";
  const next = plan && !isGuard(i.step) ? "" : (i.step === "order" ? `<div class="gpn"><span class="gpc">${elsewhere}</span></div>` : "") + nextLine(forCompany(stepOfId(i.step), c.name), i.routines, brand, i.step);
  const admin = c.role === "owner" || c.role === "admin";
  const own = c.domains
    .map(
      (d) =>
        `<li><span class="name">${d.live ? ext(d.hostname) : escapeHtml(d.hostname)}</span>${!d.live && d.runsAt ? `<span class="runs">→ ${extUrl(d.runsAt)}</span>` : ""}<span class="end">${appLabel(d)} <span class="pill${d.live ? "" : " off"}">${d.live ? "Live" : "Pending"}</span>${
          admin ? `<a href="${domainPagePath(c, d.app)}">Settings</a>` : ""
        }</span></li>`
    )
    .join("");
  const links = [
    admin ? `<a href="${domainPagePath(c, "site")}">Own domain</a>` : "",
    c.role === "owner" ? `<a href="${companyPath(c, "domains")}">Domains bought here</a>` : "",
    // Its money on /billing (the owner pays: billing-cycle.ts)
    c.role === "owner" ? `<a href="/billing?company=${encodeURIComponent(c.slug)}">Billing</a>` : "",
    // Someone in the team who may pay for it, or does (/pay: payer-routes.ts)
    i.pay ? `<a href="/pay/${encodeURIComponent(c.id)}">${i.pay === "pays" ? "You pay for it" : "Pay for it"}</a>` : ""
  ].filter(Boolean);
  // Their own AI still to confirm for a company that holds customer data: in that card; a member, who doesn't see it: a card
  const confirm = i.confirmAI ? `<h2>Confirm your AI</h2>${confirmForm(i.confirmAI, { back: "company" })}` : "";
  const body = `${lines(i.notice, i.terms)}${i.heldSocial?.length ? heldSocialsHTML(c.id, c.name, i.heldSocial) : ""}${i.shareAsk?.length ? shareAskHTML(c.id, c.name, i.shareAsk) : ""}${i.calendarAsk ? calendarAskHTML(i.calendarAsk) : ""}<p class="crumb"><a href="/dashboard">Companies</a> /</p>
<div class="head"><h1>${escapeHtml(c.name)}${euMark(c.eu)}</h1>${c.role !== "owner" ? `<span class="pill off">${escapeHtml(c.role)}</span>` : ""}</div>
${confirm && !(admin && i.customerData) ? `<div class="card" id="confirm-ai">${confirm}</div>` : ""}${next || card ? ROUTINES_LINE + next + card : ""}<div class="card"><h2>Addresses</h2><ul class="rows adr">${own}${c.parked
    .map((p) => `<li><span class="name">${escapeHtml(p.domain)}</span><span class="end">parked${p.ends ? ` · ${parkedWhen(p)}` : ""}</span></li>`)
    .join("")}${c.site?.live ? `<li><span class="name">${ext(c.appsHost)}</span><span class="end">website</span></li>` : ""}<li><span class="name">${escapeHtml(c.address)}</span><span class="end">email</span></li>${
    i.forward ? `<li><label class="sw fwd"><input type="checkbox" role="switch" data-company="${escapeHtml(c.id)}"${i.forward.waits ? " data-reload" : ""}${i.forward.on ? " checked" : ""} onchange="ownerMail(this)"><span>Forward to ${escapeHtml(i.forward.to)}</span></label>${i.forward.waits ? `<span class="hint">Off because this company only uses providers with a data processing agreement: its email stays in the inbox here until you turn this on.</span>` : ""}</li>` : ""
  }${
    i.forwardRules
      ? `<li><label class="sw fwd"><input type="checkbox" role="switch" data-rules="${escapeHtml(rulesSeen(i.forwardRules.rules))}" data-reload data-company="${escapeHtml(c.id)}"${i.forwardRules.on ? " checked" : ""} onchange="ownerMail(this)"><span>Forward by rule</span></label><span class="hint">${i.forwardRules.rules.map((r) => `${escapeHtml(r.address.startsWith("*@") ? `Every other address on ${r.address.slice(2)}` : r.address)} to ${escapeHtml(r.to)}${r.confirmed ? "" : " (not confirmed yet, so not forwarded)"}`).join("<br>")}</span>${i.forwardRules.on ? "" : `<span class="hint">Off because this company only uses providers with a data processing agreement: this email stays in the inbox here until you turn this on.</span>`}</li>`
      : ""
  }${
    i.mail ? `<li><span class="name">Email, 30 days</span><span class="end mail">${escapeHtml(i.mail)}</span></li>` : ""
  }</ul></div>${
    c.apps.length
      ? `<div class="card"><h2>Apps</h2><ul class="rows">${c.apps
          .map((a) => `<li>${link(a.url, a.name, ' class="name"')}<span class="end">${a.live ? escapeHtml(a.url.replace(/^https:\/\//, "")) : "preview"}</span></li>`)
          .join("")}</ul></div>`
      : ""
  }${
    c.repos.length ? `<div class="card"><h2>Repos</h2><ul class="rows">${c.repos.map((r) => `<li><span class="name">${extUrl(r.url)}</span></li>`).join("")}</ul></div>` : ""
  }${i.revenue ? revenueCard(c.id, i.revenue) : ""}${admin && i.team ? teamCard(c.id, i.team) : ""}${admin && i.autoConnect && (c.role === "owner" || i.autoConnect.trusts.length || i.autoConnect.managed) ? autoConnectCard(c.id, i.autoConnect, c.role === "owner", !!i.autoConnectDocs) : ""}${admin && i.secrets ? secretsCard(c.id, i.secrets) : ""}${stricterPrivacyCard((admin && i.customerData ? customerDataSwitch(c.id, i.customerData, confirm, c.repos.length > 0, c.role === "owner") : "") + (i.outsideEu ? outsideEuSwitch(c.id, i.outsideEu, c.role === "owner") : ""))}${i.dpa ? dpaCard(c, i.dpa.last, i.dpa.changed, admin, i.ownerEmail ?? null, i.dpa.saved ?? null) : ""}${
    links.length ? `<div class="links">${links.join("")}</div>` : ""
  }`;
  return shell({ title: c.name, css: (!i.dpa ? "" : admin ? FORM_DASHBOARD + FORM_CSS + DPA_CSS : DPA_CSS) + (confirm ? CONFIRM_CSS : ""), brand, current: "companies", email: i.email, me: i.me, body, scripts: [i.terms ? TERMS_SCRIPT : "", admin && i.secrets ? SECRETS_SCRIPT : "", admin && i.customerData ? CUSTOMER_DATA_SCRIPT : "", c.role === "owner" && i.outsideEu && i.outsideEu !== "unread" ? OUTSIDE_EU_SCRIPT : "", i.forward ? OWNER_MAIL_SCRIPT : "", i.revenue?.owner ? REVENUE_SCRIPT : "", admin && i.dpa ? DPA_SCRIPT : "", next || card ? ROUTINES_SCRIPT : ""], approvals: i.approvals });
}

/** The Team card, for the owner and admins: who is in and the open invites
 *  (team-page.ts), and for the owner, where someone else may pay
 *  (payer-of.ts payersReady), who pays, one button per person. */
export interface TeamCardView {
  /** The personal accounts whose messages who joins can read (social/inbox-share.ts) */
  reads?: string | null;
  /** Whose calendars it can use (calendar/calendar-share.ts), and whose appointments who joins sees */
  calendars?: { rows: CompanyCalendar[]; me: string; seen: string | null };
  people: { id: string; email: string; name: string | null; role: string; /** Who made the link they came in by */ byLinkFrom: string | null; /** The viewer may take them out */ remove: boolean }[];
  invites: { id: string; email: string; link: boolean; /** A link for a few: "2 of 10 joined" */ joined: string | null; /** Who made it */ by: string; until: number }[];
  pay?: {
    may: string[];
    pays: string | null;
    /** A payer ended: the day the owner's wallet stops paying; paused: over */
    grace: { until: string; paused: boolean } | null;
  } | null;
}
function teamCard(companyId: string, t: TeamCardView): string {
  const form = (action: string, fields: Record<string, string>, text: string, cls = "sec sm", ask = "") =>
    `<form method="post" action="${action}"${ask ? ` data-ask="${escapeHtml(ask)}" onsubmit="return confirm(this.dataset.ask)"` : ""}>${Object.entries(fields)
      .map(([k, v]) => `<input type="hidden" name="${k}" value="${escapeHtml(v)}">`)
      .join("")}<button type="submit" class="${cls}">${text}</button></form>`;
  const team = `/api/company/${encodeURIComponent(companyId)}/team`;
  const pay = `/pay/${encodeURIComponent(companyId)}`;
  const p = t.pay;
  const other = !!p && t.people.some((x) => x.id === p.pays && x.role !== "owner");
  // (alone in the team: nothing to choose, unless the days after a payer run)
  const choose = !!p && (t.people.length > 1 || !!p.grace);
  const payPart = (x: TeamCardView["people"][number]) => {
    if (!p || !choose) return "";
    const pays = x.id === p.pays;
    const pill = pays && !p.grace?.paused ? `<span class="pill">Pays</span>` : "";
    if (x.role === "owner") return pill + (other || p.grace ? form(pay, { op: "own" }, "I'll pay", p.grace ? "sm" : "sec sm") : "");
    return pill + (p.may.includes(x.id) ? `${pays ? "" : "· may pay"}${form(pay, { op: "take", user: x.id }, "Take back")}` : form(pay, { op: "give", user: x.id }, "Let them pay"));
  };
  const row = (x: TeamCardView["people"][number]) =>
    `<li><span class="name">${escapeHtml(x.email)}${x.byLinkFrom ? `<small>by link from ${escapeHtml(x.byLinkFrom)}</small>` : ""}</span><span class="end">${escapeHtml(x.role)} ${payPart(x)}${x.remove ? form(team, { op: "remove", user: x.id }, "Remove", "sec sm", `Remove ${x.email}? Their AI stops here at once, and so do all open invite links.`) : ""}</span></li>`;
  const open = (i: TeamCardView["invites"][number]) =>
    `<li><span class="name muted">${i.link ? `Invite link${i.joined ? ` · ${escapeHtml(i.joined)}` : ""}` : escapeHtml(i.email)}<small>from ${escapeHtml(i.by)}, until ${new Date(i.until).toISOString().slice(0, 10)}</small></span><span class="end">${i.link ? "" : "invited"}${i.link ? form(team, { op: "withdraw", id: i.id }, "Withdraw") : ""}</span></li>`;
  const note = !choose
    ? ""
    : p!.grace
      ? `<p class="hint">${p!.grace.paused ? "Nobody pays: its apps are paused." : `On your wallet until ${escapeHtml(p!.grace.until.slice(0, 10))}, then its apps pause.`}</p>`
      : other
        ? `<p class="hint">They pay what its apps use. Its domains, phone and ads stay yours.</p>`
        : `<p class="hint">Someone you let pay accepts it themselves, with their own card. Until then you pay.</p>`;
  return `<div class="card" id="team"><h2>Team</h2><ul class="rows team">${t.people.map(row).join("")}${t.invites.map(open).join("")}<li><span class="name">Invite with a link</span><span class="end">${form(team, { op: "link" }, "One person", "sm")}${form(team, { op: "link", for: "few" }, "A few friends")}</span></li></ul>${t.reads ? `<p class="hint">Whoever joins can read the comments and messages of ${escapeHtml(t.reads)}. Each person turns their own off on <a href="/account#socials">their account page</a>.</p>` : ""}${t.calendars ? companyCalendarsHTML(t.calendars.rows, t.calendars.me) : ""}${t.calendars?.seen ? `<p class="hint">Whoever joins can see the appointments in ${escapeHtml(t.calendars.seen)}, and add new ones.</p>` : ""}${note}</div>`;
}

const revokeButton = (g: GrantListItem) => `<button type="button" data-grant="${escapeHtml(g.id)}" onclick="revoke(this)">Revoke</button>`;
const usedOn = (at: string | null) => (at ? escapeHtml(at.slice(0, 10)) : "");

/** The connected agents, one row per client name: one grant as it is, more
 *  as "Claude ×6 · last used ..." that opens to each grant, and Revoke all */
function agentRows(grants: GrantListItem[]): string {
  if (!grants.length) return `<li class="none"><span class="muted">None yet.</span></li>`;
  const groups = new Map<string, GrantListItem[]>();
  for (const g of grants) groups.set(g.client, [...(groups.get(g.client) ?? []), g]);
  return [...groups]
    .map(([client, gs]) => {
      if (gs.length === 1) {
        const g = gs[0];
        return `<li><span class="name">${escapeHtml(client)}</span><span class="end">${g.lastUsedAt ? `used ${usedOn(g.lastUsedAt)}` : "not used yet"}${revokeButton(g)}</span></li>`;
      }
      const last = gs.map((g) => g.lastUsedAt ?? "").sort().pop() || null;
      const each = gs
        .map((g) => `<li><span class="name">${g.lastUsedAt ? `used ${usedOn(g.lastUsedAt)}` : "not used yet"}</span><span class="end">since ${usedOn(g.createdAt)}${revokeButton(g)}</span></li>`)
        .join("");
      return `<li class="grp"><details><summary><span class="name">${escapeHtml(client)} ×${gs.length}</span><span class="end">${last ? `last used ${usedOn(last)}` : "not used yet"}</span></summary><ul class="rows">${each}<li><span class="end"><button type="button" class="red" data-grants="${escapeHtml(gs.map((g) => g.id).join(" "))}" onclick="revokeAll(this)">Revoke all</button></span></li></ul></details></li>`;
    })
    .join("");
}

/** /account's Connected agents (id agents; /mcp in a browser sends here):
 *  /start's three AIs to add (first-run-pages.ts), the address to copy,
 *  Other AIs (/agents), and the connected ones with Revoke */
function agentsCard(brand: Brand, grants: GrantListItem[]): string {
  return `<div class="card" id="agents"><h2>Connected agents</h2><div class="connect"><ul class="opts ais">${startAiOptions({ href: startAiAddPath, newTab: ["chatgpt"] })}</ul><input class="url" readonly value="${escapeHtml(brandText(MCP_ADDRESS, brand))}" aria-label="MCP address" onfocus="this.select()"><a class="other" href="/agents">Other AIs</a></div><ul class="rows agents">${agentRows(grants)}</ul></div>`;
}

/** Who the founder is (founder-intro.ts): their words and links, escaped;
 *  a link only as https (introLink) */
function aboutCard(intro: FounderIntro | null): string {
  const links = intro?.links ?? [];
  const view = intro
    ? `${intro.text ? `<p>${escapeHtml(intro.text)}</p>` : ""}${links.length ? `<ul>${links.map((l) => `<li><a href="${escapeHtml(l)}" target="_blank" rel="noopener noreferrer nofollow">${escapeHtml(l.replace(/^https:\/\/(www\.)?|\/$/g, ""))}</a></li>`).join("")}</ul>` : ""}`
    : "";
  return `<div class="card"><h2>About you</h2>
<div class="about" id="intro-view">${view}<div class="btns"><button type="button" onclick="introEdit(true)">Edit</button>${intro ? `<button type="button" onclick="if(confirm('Delete this?'))introSend(this,{delete:true})">Delete</button>` : ""}</div></div>
<form class="about" id="intro-form" hidden onsubmit="return introSave(this)"><label>Who you are<textarea id="intro-text" name="intro" rows="4" maxlength="${INTRO_MAX}">\n${escapeHtml(intro?.text ?? "")}</textarea></label><label>Links, one per line<textarea name="links" rows="${Math.max(2, links.length)}" spellcheck="false" autocapitalize="off" placeholder="linkedin.com/in/you">\n${escapeHtml(links.join("\n"))}</textarea></label><div class="btns"><button type="submit">Save</button><button type="button" onclick="introEdit(false)">Cancel</button></div></form><p class="hint" id="intro-line" role="status"></p></div>`;
}

/** /account: who the founder is, whether their AI may confirm for them
 *  (confirm-switch.ts), and their data. Export and Delete each
 *  email a link (account.ts): the export's download, the deletion's confirm page. */
export function accountPageHTML(i: { email: string; me?: Me; brand?: Brand; intro?: FounderIntro | null; /** On: the line they agreed to (confirm-switch.ts) */ confirmInChat?: string | null; grants?: GrantListItem[]; /** Their own social accounts (account-socials.ts) */ socials?: PersonalSocials | null; /** Their calendars (capabilities/calendar/) */ calendars?: AccountCalendars | null; /** Agents buying (agent-mandate.ts) */ agentsBuying?: AgentsBuyingView | null; approvals: number }): string {
  const brand = i.brand || DEFAULT_BRAND;
  const body = `<div class="head"><h1>Account</h1></div>
${agentsCard(brand, i.grants ?? [])}
${i.socials ? personalSocialsHTML(i.socials) : ""}
${i.calendars ? accountCalendarsHTML(i.calendars) : ""}
${aboutCard(i.intro ?? null)}
<div class="card"><div class="act"><label class="sw"><input type="checkbox" role="switch" aria-describedby="confirm-line"${i.confirmInChat ? " checked" : ""} onchange="confirmInChat(this)">${CONFIRM_LABEL}</label><span class="hint" id="confirm-line">${escapeHtml(CONFIRM_RISK)} ${escapeHtml(CONFIRM_STILL)}${i.confirmInChat && i.confirmInChat !== CONFIRM_RISK ? ` ${escapeHtml(CONFIRM_AGAIN)}` : ""} Turning it on accepts our <a href="/terms">Terms</a> and <a href="/privacy">Privacy Policy</a>.</span></div></div>
${i.agentsBuying ? agentsBuyingCard(i.agentsBuying, brand) : ""}
<div class="card"><div class="act"><a href="/approvals/passkeys">Passkeys</a><span class="hint">They approve what your AI can't approve itself.</span></div></div>
<div class="card"><div class="act"><button type="button" class="sec" data-line="export-line" onclick="account(this, '/api/account/export', 'Sent. Check your email.')">Export my data</button><span class="hint" id="export-line">We email you a link to download a copy of your data.</span></div></div>
<div class="card danger"><div class="act"><button type="button" class="red" data-line="delete-line" onclick="account(this, '/api/account/delete-link', 'Sent. Open the link in your email to confirm.')">Delete my account</button><span class="hint" id="delete-line">We email you a link to confirm. Nothing is deleted before you do.</span></div></div>`;
  return shell({ title: "Account", brand, current: "account", email: i.email, me: i.me, approvals: i.approvals, body, scripts: [ACCOUNT_SCRIPT, INTRO_SCRIPT, CONFIRM_SCRIPT, REVOKE_SCRIPT, i.agentsBuying ? AGENTS_SCRIPT : ""] });
}
