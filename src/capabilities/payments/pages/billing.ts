// /billing (mcp-account.ts handleBillingPage): the founder's stable billing
// address, on both brands: the card, the monthly top-up, auto-recharge and
// limits (POSTs to /billing, same-origin only: worker.ts). The site's look (public/pricing.html: paper and ink,
// the forest green, Georgia headings, rounded cards; light or dark with
// the system) in a stylesheet of its own; the secret link pages' headers
// (pages/mcp-secret.ts): no script (but on /billing itself the chart's
// tooltip, the company picker and ?limits=1, by their hashes: BILLING_CHART_HEADERS), nothing from elsewhere, never framed or
// cached, no referrer; the form may go on to Stripe only.
// The founder's money (finances.ts) on the same page: every company they
// own (/billing), or one (/billing?company=<slug>), with ?month= for the
// charts' month, and
// the history as CSV (/billing?csv=1, with &company= for one). A company
// stored in the EU has the EU mark (eu-mark.ts): " · EU" in the picker, the
// mark in its page's header.
import { escapeHtml } from "../../../platform/types";
import { DEFAULT_BRAND, type Brand } from "../../../platform/brand";
import { SECRET_PAGE_HEADERS } from "../../../mcp/pages/mcp-secret";
import { ACCOUNT_NAV_CSS, accountNav } from "../../../platform/pages/account-nav";
import { SITE_CHROME_CSS, siteFooter } from "../../../platform/pages/site-chrome";

/** The founder in the menu: name and Google picture */
type Me = { name?: string | null; image?: string | null } | null;
import { moneyText } from "../money";
import { recurringTotals, usedThisMonth, type FinCompany, type Finances, type Recurring } from "../finances";
import type { RevenueLine } from "../stripe-connect";
import type { DailyCharts } from "../daily-costs";
import { declinedNow, whenText, type FailedRecharge } from "../billing-cycle";
import { mandateBox } from "../agent-mandate";
import { DAILY_CHART_CSS, DAILY_CHART_SCRIPT_HASH, dailyChartsHTML, type ChartLinks } from "./daily-chart";
import { PICTURE_IMG_SRC } from "../../../platform/picture";
import { CHEVRON, PROMPT_MENU_CSS, ROUTINES_LINE, ROUTINES_SCRIPT, promptMenu } from "../../../platform/pages/routines-button";
import { POPUP_CSS } from "../../../platform/pages/personal-socials";
import { EU_MARK_CSS, euMark } from "../../../platform/pages/eu-mark";

/** The page's headers: the form posts here, and goes on to Stripe's
 *  Checkout or its billing portal (a 303). */
export const BILLING_PAGE_HEADERS: Record<string, string> = {
  ...SECRET_PAGE_HEADERS,
  "Content-Security-Policy": SECRET_PAGE_HEADERS["Content-Security-Policy"]
    .replace("form-action 'self'", "form-action 'self' https://checkout.stripe.com https://billing.stripe.com")
    .replace("img-src 'self'", PICTURE_IMG_SRC)
};

/** The company picker on /billing: a company chosen opens its page (the
 *  form's GET), "All companies" /billing. Without script: its Go button. */
export const COMPANY_PICK_SCRIPT = `(function(){var s=document.querySelector(".cos select");if(s)s.addEventListener("change",function(){if(s.value)s.form.submit();else location.href="/billing"})})();`;
/** CSP's hash of COMPANY_PICK_SCRIPT (finances-test.ts checks it). */
export const COMPANY_PICK_SCRIPT_HASH = "sha256-Fm2Ua9SlyGbjlwDUeiqJo/DbKjKr8y9mxRmi1oSz0YQ=";

/** CSP's hash of ROUTINES_SCRIPT (routines-button.ts: Recurring's Edit
 *  with AI copies its prompt and closes; finances-test.ts checks it). */
export const PROMPT_MENU_SCRIPT_HASH = "sha256-LmwGixtOR0o5jOkxaQ3fCLoT/0VA+qiI5pfcv0jZz2c=";

/** /billing?limits=1 (the emails about the limits; kept through the
 *  sign-in): the limits open at once. Without it: Change limit. */
export const LIMITS_SCRIPT = `(function(){var l=document.getElementById("limits");if(l&&l.showPopover)l.showPopover()})();`;
/** CSP's hash of LIMITS_SCRIPT (finances-test.ts checks it). */
export const LIMITS_SCRIPT_HASH = "sha256-88oGXHxj592cTcxZiLrymL0VF88D4ZFepd7Oe39hRUU=";

/** /billing and one company's: the charts' tooltip, the company picker, ?limits=1
 *  and Edit with AI's menu, by their hashes (pages/daily-chart.ts, above);
 *  every other billing page runs none. */
export const BILLING_CHART_HEADERS: Record<string, string> = {
  ...BILLING_PAGE_HEADERS,
  "Content-Security-Policy": BILLING_PAGE_HEADERS["Content-Security-Policy"].replace("default-src 'none';", `default-src 'none'; script-src '${DAILY_CHART_SCRIPT_HASH}' '${COMPANY_PICK_SCRIPT_HASH}' '${LIMITS_SCRIPT_HASH}' '${PROMPT_MENU_SCRIPT_HASH}';`)
};

const STYLE = `
:root{--paper:#f7f5ef;--ink:#14130f;--muted:#6b6a62;--forest:#2f5d46;--leaf:rgba(47,93,70,.08);--leaf-line:rgba(47,93,70,.28);--rule:rgba(20,19,15,.14);--card:#fffdf8;--amber:#b7791f;--warn:rgba(183,121,31,.1);--sans:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;--serif:Georgia,'Times New Roman',serif}
@media (prefers-color-scheme:dark){:root{--paper:#10120f;--ink:#ecebe5;--muted:#9a9a92;--forest:#8fc3a5;--leaf:rgba(143,195,165,.08);--leaf-line:rgba(143,195,165,.3);--rule:rgba(236,235,229,.16);--card:#171a16;--amber:#e3b55b;--warn:rgba(227,181,91,.1)}}
*{margin:0;padding:0;box-sizing:border-box}
html,body{background:var(--paper);color:var(--ink)}
body{font-family:var(--sans);font-size:15px;line-height:1.5;-webkit-font-smoothing:antialiased}
a{color:inherit;text-underline-offset:3px}
.wrap{width:100%;max-width:820px;margin:0 auto;padding:0 24px}
:root{--site-w:828px}
nav{display:flex;justify-content:space-between;align-items:center;padding-top:28px}
.brand{display:flex;align-items:center;gap:10px;font-family:var(--serif);font-size:22px;font-weight:700;text-decoration:none;letter-spacing:-.3px}
.brand .mark{width:26px;height:26px}
.links{display:flex;gap:22px;font-size:15px}
.links a{text-decoration:none;color:var(--muted)}
.links a:hover{color:var(--ink)}
main.wrap{padding-top:44px;padding-bottom:24px}
h1,h2,h3{font-family:var(--serif);font-weight:700;letter-spacing:-.3px}
h1{font-size:clamp(32px,4.4vw,44px);line-height:1.1;letter-spacing:-1px}
h2{font-size:21px;margin-bottom:12px;display:flex;align-items:center;gap:10px;flex-wrap:wrap}
h3{font-size:18px;margin-bottom:10px}
h3 small{font-family:var(--sans);font-weight:400;font-size:13px;color:var(--muted);margin-left:6px}
.head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:22px}
.muted,.can{color:var(--muted);font-size:14px}
.can{margin-top:14px}
.can a,.note a{color:var(--forest)}
.msg{border-radius:12px;padding:10px 14px;font-size:14px;margin-bottom:14px;border:1px solid var(--leaf-line);background:var(--leaf)}
.msg.warn{border-color:var(--amber);background:var(--warn)}
.card{background:var(--card);border:1px solid var(--rule);border-radius:14px;padding:20px 22px;min-width:0}
.card+.card,.grid{margin-top:16px}
.feat{border-color:var(--forest);background:var(--leaf);box-shadow:0 0 0 1px var(--forest),0 10px 30px rgba(47,93,70,.12)}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:16px}
.grid>.card{margin-top:0}
.grid+.card{margin-top:16px}
/* the summary */
.sum{display:grid;grid-template-columns:auto 1fr;gap:28px;align-items:center}
.k{display:block;font-size:13px;color:var(--muted)}
.big{display:block;font-family:var(--serif);font-size:40px;font-weight:700;letter-spacing:-.8px;line-height:1.1;font-variant-numeric:tabular-nums}
.stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:18px}
.stats.four{grid-template-columns:repeat(4,minmax(0,1fr))}
.big.low{color:var(--amber)}
/* Available to spend: the number, the rest in its tooltip */
.av-n{display:inline-block;cursor:help;border-radius:8px}
.av-n:focus-visible{outline:2px solid var(--forest);outline-offset:4px}
.av-n .k svg{width:13px;height:13px;margin-left:5px;vertical-align:-2px}
.avail>small{display:block;font-size:12.5px;color:var(--amber);margin-top:2px}
.avail>.msg{margin:12px 0 0}
.avail .dc-tip>span{margin-top:6px}
#limits .row{margin-top:14px}
.card.alert{border-color:var(--amber);background:var(--warn);margin-bottom:16px}
.card.alert p+p,.card.alert p+form{margin-top:10px}
.stats dt{font-size:13px;color:var(--muted)}
.stats dd{font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.stats dd.lines{white-space:normal}
.bar{display:block;height:4px;border-radius:2px;background:var(--rule);margin-top:6px;overflow:hidden}
.bar i{display:block;height:100%;background:var(--forest);border-radius:2px}
.bar.hi i{background:var(--amber)}
/* rows, fields, buttons */
.row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.row+.row,.row+form,form+.row,form+form{margin-top:12px}
.acts{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.acts form{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:0}
.kv{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 0;border-bottom:1px solid var(--rule)}
.kv:last-of-type{border-bottom:0}
.kv>span:first-child{color:var(--muted);font-size:14px}
.kv b{font-weight:600;font-variant-numeric:tabular-nums;text-align:right}
.money{display:inline-flex;align-items:center;gap:4px;border:1px solid var(--rule);border-radius:10px;padding:0 10px;background:var(--paper);color:var(--muted);font-size:14px}
.money:focus-within{border-color:var(--forest)}
.money input{width:64px;border:0;background:transparent;color:var(--ink);font:600 15px var(--sans);padding:8px 0;font-variant-numeric:tabular-nums;outline:none}
.check{display:flex;align-items:center;gap:8px;font-size:14px;color:var(--muted);cursor:pointer}
.check input{width:16px;height:16px;accent-color:var(--forest)}
.check.agents{align-items:flex-start;font-size:13px;line-height:1.45}
.check.agents input{flex:none;margin-top:1px}
input.eur{width:72px;font:600 15px var(--sans);border:1px solid var(--rule);border-radius:8px;padding:2px 6px;margin:0 2px;background:var(--paper);color:var(--ink)}
button{font:600 14px var(--sans);border-radius:999px;padding:9px 18px;cursor:pointer;border:1px solid var(--ink);background:var(--ink);color:var(--paper);white-space:nowrap;transition:transform .15s ease}
button:hover{transform:translateY(-1px)}
.feat button.pri{background:var(--forest);border-color:var(--forest);color:var(--paper)}
button.sec{background:transparent;color:var(--ink);border-color:var(--rule)}
button.sec:hover{border-color:var(--muted)}
button.sm{padding:5px 12px;font-size:13px}
button.link{background:none;border:0;padding:0;color:var(--muted);font:inherit;text-decoration:underline;text-underline-offset:2px}
button.link:hover{color:var(--ink);transform:none}
.pill{font:600 12px var(--sans);letter-spacing:.2px;border-radius:999px;padding:3px 10px;background:var(--forest);color:var(--paper)}
.pill.off{background:var(--rule);color:var(--ink)}
.pill.bad{background:var(--amber);color:var(--paper)}
.note{font-size:13px;color:var(--muted);margin-top:10px}
.pay{display:flex;align-items:center;justify-content:space-between;gap:8px 16px;flex-wrap:wrap;padding:10px 0;border-top:1px solid var(--rule)}
h3+.pay{border-top:0;padding-top:0}
.pay small{display:block;color:var(--muted)}
.pay button.link{font-size:13px}
.pay.own{justify-content:flex-start;margin:0}
/* tables */
table{width:100%;border-collapse:collapse;font-size:14px}
td{padding:7px 0;border-bottom:1px solid var(--rule)}
tr:last-child td{border-bottom:0}
td+td{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap;padding-left:12px}
tr.tot td{font-weight:600}
th{font:400 13px var(--sans);color:var(--muted);text-align:right;padding:0 0 6px 12px;white-space:nowrap}
th:first-child{text-align:left;padding-left:0}
td small{color:var(--muted);font-size:12.5px}
td .pill{font-size:11px;padding:1px 8px;margin-left:6px}
td form.inl{display:inline;margin-left:6px}
td a{text-decoration:none}
td a:hover{text-decoration:underline}
.tight td{padding:6px 0}
.tw{overflow-x:auto}
.cos{display:flex;align-items:center;gap:8px;margin:-8px 0 18px}
.cos select,.own select{font:14px var(--sans);color:var(--ink);background:var(--card);border:1px solid var(--rule);border-radius:10px;padding:6px 10px;max-width:min(280px,100%);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cos select:focus,.own select:focus{outline:none;border-color:var(--forest)}
.cos .co{display:inline-flex;align-items:center;gap:6px;max-width:min(320px,100%);font-size:13px;padding:4px 6px 4px 12px;border-radius:999px;background:var(--ink);color:var(--paper)}
.cos .co span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cos .co a{text-decoration:none;padding:0 6px;opacity:.8}
.cos .co a:hover{opacity:1}
.msg ul{list-style:none;display:grid;gap:2px}
.pays summary{cursor:pointer;font-weight:600}
.pays table,.pays .msg{margin-top:10px}
.pays .msg{margin-bottom:0}
.pays summary .pill{margin-left:6px;vertical-align:1px}
/* Recurring: its AI menu at the top right */
.rec{position:relative}
.rec .pays summary{padding-right:130px}
.rt.ai{position:absolute;top:16px;right:18px}
.rt.ai summary{display:inline-flex;align-items:center;gap:2px;font:600 13px var(--sans);border:1px solid var(--rule);border-radius:999px;padding:4px 8px 4px 12px;color:var(--ink)}
.rt.ai summary:hover,.rt.ai[open] summary{border-color:var(--muted)}
.rt.ai summary svg{width:14px;height:14px}
.rt.ai .menu{left:auto;right:0}
.rec .copied{font-size:13px;color:var(--muted);margin-top:8px}
h3 small a{color:var(--forest)}
.page-links{display:flex;gap:20px;flex-wrap:wrap;align-items:center;font-size:13px;color:var(--muted);margin-top:24px}
.page-links form{display:inline}
.page-links a{color:var(--muted);text-underline-offset:2px}
@media (max-width:680px){
  .wrap{padding:0 18px}
  .sum{grid-template-columns:1fr;gap:16px}
  .stats,.stats.four{grid-template-columns:1fr 1fr}
  .grid{grid-template-columns:1fr}
  .card{padding:18px}
  td.w{white-space:normal}
  table.co td:nth-child(2),table.co th:nth-child(2){display:none}
}
@media (max-width:380px){.stats,.stats.four{grid-template-columns:1fr}}${DAILY_CHART_CSS}${POPUP_CSS}${EU_MARK_CSS}
${PROMPT_MENU_CSS}`;

/** A page in the site's look: the menu (account-nav.ts; brand none: the mark
 *  alone, email none: no Sign out), the body, the page's own links under it,
 *  the site's footer (site-chrome.ts; brand none: none, the page names no brand). */
export function shell(title: string, body: string, brand: Brand | null, links = "", email = "", approvals: number | null = null, me: Me = null): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer"><title>${escapeHtml(title)}</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>${STYLE}${ACCOUNT_NAV_CSS}${SITE_CHROME_CSS}</style></head><body>
${accountNav({ current: "billing", email, me, brand, approvals })}
<main class="wrap">${body}${links ? `<p class="page-links">${links}</p>` : ""}</main>
${brand ? siteFooter(brand, { script: false }) : ""}
</body></html>`;
}

/** A one-line message (signed out, Stripe unavailable). */
export function billingMessageHTML(title: string, message: string): string {
  return shell(title, `<h1>${escapeHtml(title)}</h1><p class="muted">${escapeHtml(message)}</p><p class="can"><a href="/billing">Billing</a></p>`, null);
}

/** The billing page (mcp-account.ts handleBillingPage): the card
 *  and auto-recharge, both limits, this month, last month's statement;
 *  every change is the founder's own click (a same-origin POST). */
export interface BillingV3View {
  email: string;
  /** What waits on /approvals (the menu) */
  approvals: number;
  /** the founder's name and Google picture, for the menu */
  me?: Me;
  /** Ever topped up the wallet (any top-up in the ledger): no "Free this month" */
  toppedUp?: boolean;
  card: string | null;
  autoOn: boolean;
  belowUsd: number;
  amountUsd: number;
  balanceUsd: number;
  allowance: { usd: number; usedUsd: number };
  purchaseLimitUsd: number;
  monthlyLimitUsd: number;
  spentUsd: number;
  maxLimitUsd: number;
  /** Come for the limits (?limits=1): their window open */
  openLimits?: boolean;
  /** Of the balance: what companies' open holds keep (wallet.ts
   *  walletNumbers), what is left to spend, and the holds per company
   *  (reservedByCompany; unset: not read). */
  reservedUsd: number;
  availableUsd: number;
  reserved?: { name: string; usd: number }[];
  /** A declined auto-recharge not paid yet (billing-state.ts). charge: as
   *  Stripe has it (declinedStripe.failedRecharge), null when it couldn't be
   *  read; payUsd: Pay now's top-up (the declined credit, more when the
   *  grace's overdraft used more); vat: VAT comes on top at Stripe. */
  failed: {
    at: string;
    graceEndsAt: string | null;
    inGrace?: boolean;
    charge?: FailedRecharge | null;
    payUsd?: number;
    vat?: boolean;
    /** What it means now (billing-state.ts declinedNow); unset: said from graceEndsAt alone */
    means?: string;
    /** Back from Stripe's page (?wallet=topped-up): no second Pay now while its webhook is on the way */
    paying?: boolean;
  } | null;
  paused: string | null;
  companies: { name: string; usd: number }[];
  statement: { month: string; costUsd: number; earnedUsd: number; netUsd: number } | null;
  /** Cards (company-card.ts). monthly: the monthly top-up's, when it isn't
   *  the main one. companies: their own card, their own billing details */
  cards?: { monthly: string | null; /** Agents buying is on: for the main card of now only */ agents: boolean; companies: { id: string; name: string; card: { label: string; gone: boolean; renewals: boolean } | null; details: boolean }[] };
  /** The monthly top-up running (monthly-topup.ts), or null */
  monthly?: { amountUsd: number; status: string; nextChargeOn: string | null } | null;
  /** The amount asked for (the agent's propose, /pricing), USD: it comes first
   *  then. None: without a card, adding one comes first */
  monthlyAsk?: number;
  monthlyMin?: number;
  monthlyMax?: number;
  bonusUsd?: number;
  /** Credit expiring in the next 30 days */
  expiring?: { usd: number; firstOn: string } | null;
  done?: string;
  /** The founder's money across their companies (finances.ts) */
  fin?: Finances;
  /** This month per day and company: paid, sold (daily-costs.ts) */
  daily?: DailyCharts | null;
  /** The ids of their companies stored in the EU (eu-mark.ts) */
  eu?: string[];
  now?: number;
}

const usd = (n: number) => `${n < 0 ? "-" : ""}$${Math.abs(n).toFixed(2)}`;
/** A thin bar: used of a total (full, amber from 90%) */
const bar = (used: number, total: number) => {
  const pct = total > 0 ? Math.min(100, Math.max(0, (used / total) * 100)) : used > 0 ? 100 : 0;
  return `<span class="bar${pct >= 90 ? " hi" : ""}"><i style="width:${Math.round(pct)}%"></i></span>`;
};
/** A number field with its $ in front (the label for screen readers) */
export const moneyInput = (label: string, attrs: string) => `<label class="money" title="${escapeHtml(label)}">$<input ${attrs} aria-label="${escapeHtml(label)}"></label>`;

export function billingV3HTML(v: BillingV3View, brand: Brand = DEFAULT_BRAND): string {
  const m = usd;
  const row = (k: string, val: string, cls = "") => `<tr${cls ? ` class="${cls}"` : ""}><td>${escapeHtml(k)}</td><td>${val}</td></tr>`;
  const bad = v.failed ? failedHTML(v) : v.paused ? `<p class="msg warn">${escapeHtml(v.paused)}</p>` : "";
  // Nothing asked for and nothing running: paying for use comes first, a fixed amount a month is the extra
  const payg = !v.card && !v.monthly && !v.monthlyAsk;
  const card = `<section class="card${payg ? " feat" : ""}" id="add-card">
<h3>${v.card ? "Top up and auto-recharge" : "Add a card"}</h3>
${v.card ? "" : `<p class="note">Companies are free. Add a card only when you want something that needs one, and pay for what you use.</p>\n`}<form method="post" action="/billing"><input type="hidden" name="op" value="topup">
<div class="row"><span class="muted">${v.card ? "Top up" : "First top-up"}</span>${moneyInput(v.card ? "Pay (USD)" : "Pay and save a card (USD)", `name="amount" type="number" min="10" max="1000" value="20"`)}
<label class="check"><input type="checkbox" name="auto" value="1"${v.autoOn || !v.card ? " checked" : ""}> Auto-recharge: below $5, add $20</label></div>
${v.card ? "" : `<div class="row">${mandateBox(brand)}</div>\n`}${v.card && v.failed ? `<p class="note">The card you pay with becomes your main card.</p>\n` : ""}<div class="row"><button type="submit"${v.card ? ` class="sec"` : payg ? ` class="pri"` : ""}>${v.card ? "Pay" : "Add card"}</button></div>
</form>
${v.card ? `<div class="row"><span class="muted">Auto-recharge ${v.autoOn ? `on: below ${m(v.belowUsd)}, add ${m(v.amountUsd)}` : "off"}</span><span class="acts"><form method="post" action="/billing"><input type="hidden" name="op" value="auto"><input type="hidden" name="on" value="${v.autoOn ? "0" : "1"}"><button type="submit" class="sec sm">${v.autoOn ? "Turn off" : "Turn on"}</button></form></span></div>` : ""}
</section>`;
  const companies = v.fin
    ? paidForHTML(v.fin)
    : v.companies.length
      ? `<section class="card"><h3>This month per company</h3><table>${v.companies.map((c) => row(c.name, m(c.usd))).join("")}</table></section>`
      : "";
  const statement = v.statement
    ? `<section class="card"><h3>Last month<small>${escapeHtml(v.statement.month)}</small></h3><table>${row("Cost", m(v.statement.costUsd))}${v.statement.earnedUsd ? row("Builder share", m(v.statement.earnedUsd)) + row("Net", m(v.statement.netUsd), "tot") : ""}</table></section>`
    : "";
  const usage = v.fin ? statement : companies && statement ? `<div class="grid">${companies}${statement}</div>` : companies || statement;
  const links = `<a href="/pricing">Pricing</a>`;
  return shell(
    `Billing — ${brand.name}`,
    `<div class="head"><h1>Billing</h1></div>
${v.fin ? companyBar(v.fin, v.eu) : ""}
${v.done ? `<p class="msg">${escapeHtml(v.done)}</p>` : ""}${bad}${v.fin ? alertsHTML(v.fin) : ""}
${availableHTML(v)}
${cardsHTML(v)}
${dailyChartsHTML(v.daily, chartLinks(null), monthOfLimitHTML(v))}
${v.fin ? companies : ""}
<div class="grid">${payg ? `${card}\n${monthlyHTML(v, brand, false)}` : `${monthlyHTML(v, brand)}\n${card}`}</div>
${v.fin ? historyHTML(v.fin) + recurringHTML(v.fin) + usage : usage}`,
    brand,
    links,
    v.email,
    v.approvals,
    v.me ?? null
  );
}

/** The bank's reason for a decline, in a few words (Stripe's decline_code or code). */
function declineReason(code: string | null | undefined): string {
  switch (code) {
    case "insufficient_funds":
      return "your bank declined it (not enough funds)";
    case "expired_card":
      return "the card has expired";
    case "authentication_required":
      return "your bank wants you to confirm it, which only you can do";
    case "lost_card":
    case "stolen_card":
    case "pickup_card":
      return "your bank blocked the card";
    case undefined:
    case null:
    case "":
      return "it didn't go through";
    default:
      return "your bank declined it";
  }
}

/** A declined auto-recharge not paid yet, at the top of /billing: what
 *  failed, what it means now, and Pay now (the top-up's own Stripe page,
 *  for the declined amount: op topup). Gone once a payment clears it
 *  (wallet-stripe.ts settlePayment, main-card.ts setMainCard). */
function failedHTML(v: BillingV3View): string {
  const f = v.failed!;
  const c = f.charge ?? null;
  const card = c?.card || v.card;
  const amount = c ? (c.taxCents ? `${usd(c.cents / 100)} (${usd(c.creditCents / 100)} credit + ${usd(c.taxCents / 100)} VAT)` : usd(c.cents / 100)) : `${usd(v.amountUsd)}${f.vat ? " plus VAT" : ""}`;
  const pay = f.payUsd ?? (c ? c.creditCents / 100 : v.amountUsd);
  const inGrace = f.inGrace ?? !v.paused;
  const means = f.means ?? declinedNow({ graceEndsAt: f.graceEndsAt, inGrace, paused: false, limitCents: 0, overdraftUsd: 0 });
  return `<section class="card alert" id="pay">
<h2>Your card was declined <span class="pill bad">${inGrace && !v.paused ? "Payment failed" : "Paused"}</span></h2>
<p>On ${escapeHtml(whenText(f.at))} we tried to charge ${escapeHtml(amount)} to ${card ? escapeHtml(card) : "your card"} for your usage wallet, and ${escapeHtml(declineReason(c?.reason))}. No credit was added.</p>
<p>${escapeHtml(means)}</p>
${
  f.paying
    ? `<p class="note">We're waiting for Stripe to confirm your payment: this box goes away then. Don't pay again; reload in a minute.</p>`
    : `<form method="post" action="/billing" class="row"><input type="hidden" name="op" value="topup"><input type="hidden" name="amount" value="${pay}"><button type="submit">Pay now</button><span class="muted">${usd(pay)}${f.vat ? " + VAT" : ""}, on Stripe's page</span></form>
<p class="note">Pay with this card again or another one: the card you pay with becomes your main card. This box goes away once the payment is through.</p>`
}
</section>`;
}

/** The first card: what is left to spend. Its tooltip (the charts': hover,
 *  tap or focus) has the rest: the balance, what is reserved and by which
 *  companies (largest first, the rest in one line), in a few words why. On
 *  the card itself only what needs the founder: credit about to expire,
 *  little or nothing left. */
function availableHTML(v: BillingV3View): string {
  const m = usd;
  const available = v.availableUsd;
  const r = v.reservedUsd;
  const cents = (n: number) => Math.round(n * 100);
  // (a founder with nothing yet, no card, balance or hold: no warning)
  const low = available < Math.max(v.belowUsd, 0.01) && (!!v.card || !!v.failed || r > 0 || v.balanceUsd !== 0);
  let warn = "";
  if (low) {
    const head =
      cents(available) <= 0
        ? `You have no credit left to spend: ${
            r <= 0 ? `your balance is ${m(v.balanceUsd)}` : cents(available) === 0 ? `all ${m(v.balanceUsd)} of your balance is reserved by your companies` : `your companies reserved ${m(r)}, ${m(-available)} more than your balance of ${m(v.balanceUsd)}`
          }.`
        : `Only ${m(available)} is left to spend.`;
    const tail = v.failed
      ? " Your card was declined, so it wasn't recharged: Pay now, above."
      : v.card && v.autoOn
        ? ` Auto-recharge adds ${m(v.amountUsd)} when a company needs more.`
        : " Top up below; until then your companies' apps stop once they've used what they reserved.";
    warn = `<p class="msg warn">${escapeHtml(head + tail)}</p>`;
  }
  const list = v.reserved ?? [];
  const shown = list.length > RESERVED_ROWS + 1 ? list.slice(0, RESERVED_ROWS) : list;
  const rest = list.slice(shown.length);
  const li = (k: string, val: string, sub = "") => `<li><span>${escapeHtml(k)}</span><span>${val}</span>${sub}</li>`;
  const per = shown.map((c) => li(c.name, m(c.usd))).join("") + (rest.length ? li(`${rest.length} other companies`, m(rest.reduce((s, c) => s + c.usd, 0))) : "");
  return `<section class="card dc avail">
<div class="av-n" tabindex="0" role="button" aria-label="Available to spend: ${m(available)}" aria-describedby="avail" data-tip="avail"><span class="k">Available to spend${INFO}</span><b class="big${low ? " low" : ""}">${m(available)}</b></div>
${v.expiring ? `<small>${m(v.expiring.usd)} expires ${escapeHtml(v.expiring.firstOn)}</small>\n` : ""}${warn}<div class="dc-tip" id="avail" role="tooltip" hidden><ul>${li("Balance", m(v.balanceUsd))}${li("Reserved", m(r), per ? `<ul class="sub">${per}</ul>` : "")}${v.toppedUp ? "" : li("Free this month", `${m(v.allowance.usedUsd)} of ${m(v.allowance.usd)}`)}</ul><span>Reserved: set aside for your companies' use, not booked yet. What they don't use comes back.</span></div>
</section>`;
}
/** Companies named under Reserved; the rest in one line */
const RESERVED_ROWS = 5;
const INFO = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="6.5"/><path d="M8 7.5v3.5M8 5v.01"/></svg>`;

/** In Cost per day: this month's cost of the monthly limit (one sum:
 *  agent-spend.ts SPENT, which the chart adds up to), Change limit after
 *  it, and the window that opens: both limits (op limits). */
function monthOfLimitHTML(v: BillingV3View): string {
  const whole = (n: number) => (n % 1 ? usd(n) : `$${n}`);
  return `<p class="dc-sum">This month: <b>${usd(v.spentUsd)}</b> of ${whole(v.monthlyLimitUsd)} <button type="button" class="link" popovertarget="limits">Change limit</button></p>${bar(v.spentUsd, v.monthlyLimitUsd)}
<div popover class="sop" id="limits" role="dialog" aria-labelledby="limits-h"><div class="soh"><h2 id="limits-h">Limits</h2><button type="button" class="sec sm" popovertarget="limits" popovertargetaction="hide">Close</button></div>
<form method="post" action="/billing"><input type="hidden" name="op" value="limits">
<div class="kv"><span>Monthly limit</span>${moneyInput("Monthly limit (USD)", `name="monthly" type="number" min="0" max="${v.maxLimitUsd}" value="${v.monthlyLimitUsd}" autofocus`)}</div>
<div class="kv"><span>One purchase by your AI</span>${moneyInput("One purchase by your AI (USD)", `name="purchase" type="number" min="0" max="${v.maxLimitUsd}" value="${v.purchaseLimitUsd}"`)}</div>
<div class="row"><button type="submit">Save limits</button></div></form></div>${v.openLimits ? `
<script>${LIMITS_SCRIPT}</script>` : ""}`;
}

/** The one place for cards and billing details: which card pays for what,
 *  each with its change. */
function cardsHTML(v: BillingV3View): string {
  if (!v.cards) return "";
  const act = (op: string, text: string, cls: string, company = "", label = "") =>
    `<form method="post" action="/billing"><input type="hidden" name="op" value="${op}">${company ? `<input type="hidden" name="company" value="${escapeHtml(company)}">` : ""}<button type="submit" class="${cls}"${label ? ` aria-label="${escapeHtml(label)}"` : ""}>${text}</button></form>`;
  const portal = (company = "", name = "") => act("portal", "Billing details and invoices", "link", company, name && `${name}: billing details and invoices`);
  const line = (name: string, val: string, note: string, acts: string) =>
    `<div class="pay"><div><b>${escapeHtml(name)}</b> ${escapeHtml(val)}${note ? `<small>${escapeHtml(note)}</small>` : ""}</div><div class="acts">${acts}</div></div>`;
  const own = v.cards.companies.filter((c) => c.card || c.details);
  const without = v.cards.companies.filter((c) => !c.card);
  return `<section class="card" id="cards">
<h3>Cards</h3>
${line("Main card", v.card ?? "none", `Pays for everything, except what a company's own card pays.${v.cards.monthly ? ` Your monthly top-up is still on ${v.cards.monthly}: Change card moves it too.` : ""}`, (v.card ? act("card", "Change card", "sm") : `<a href="#add-card">Add a card</a>`) + portal())}
${own
  .map((c) =>
    line(
      c.name,
      c.card ? c.card.label : "main card",
      !c.card
        ? ""
        : c.card.gone
          ? "Stopped working. Nothing is charged until you change or remove it."
          : c.card.renewals
            ? "Its domains, renewals and orders."
            : "Its domains and orders, on your account's invoices. Change it to put renewals and invoices on this company.",
      (c.card ? act("card", "Change", "sec sm", c.id, `Change ${c.name}'s card`) + act("card-remove", "Remove", "sec sm", c.id, `Remove ${c.name}'s card`) : "") + (c.details ? portal(c.id, c.name) : "")
    )
  )
  .join("\n")}
${without.length ? `<form method="post" action="/billing" class="pay own"><input type="hidden" name="op" value="card"><select name="company" aria-label="Company" required><option value="">Choose a company</option>${without.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`).join("")}</select><button type="submit" class="sec sm">Give it its own card</button></form>` : ""}
<p class="note">Usage, phone numbers and ads always go through your wallet, so the main card.${v.failed ? "" : " A card you pay with once doesn't replace these."}${v.cards.agents ? ` After Change card, allow <a href="/account#agents-buying">Agents buying</a> again.` : ""}</p>
</section>`;
}

/** The monthly top-up's part of /billing: what runs, or the form that
 *  starts it (the amount the agent proposed filled in). first: the page's
 *  main choice; else an extra, without an amount on its button. */
function monthlyHTML(v: BillingV3View, brand: Brand, first = true): string {
  const m = (n: number) => `$${n % 1 ? n.toFixed(2) : n}`;
  const min = v.monthlyMin ?? 10;
  const max = v.monthlyMax ?? 1000;
  const mo = v.monthly;
  const amount = (val: number, label: string) =>
    `${moneyInput(`${label} (USD a month)`, `name="amount" type="number" min="${min}" max="${max}" step="1" value="${val}"`)}<span class="muted">a month</span>`;
  const op = (act: string, text: string) =>
    `<form method="post" action="/billing"><input type="hidden" name="op" value="monthly"><input type="hidden" name="act" value="${act}"><button type="submit" class="sec">${escapeHtml(text)}</button></form>`;
  if (!mo) {
    const ask = v.monthlyAsk ?? 50;
    return `<section class="card${first ? " feat" : ""}">
${first ? "<h2>Monthly top-up</h2>" : "<h3>Monthly top-up<small>optional</small></h3>"}
<form method="post" action="/billing"><input type="hidden" name="op" value="monthly"><input type="hidden" name="act" value="set">
<div class="row">${amount(ask, "Add to your wallet each month")}<button type="submit" class="${first ? "pri" : "sec"}">${first ? `Start ${escapeHtml(m(ask))} a month` : "Start"}</button></div>
<div class="row">${mandateBox(brand)}</div></form>
<p class="note">First charge now${v.card ? ", on your saved card" : `; $${v.bonusUsd ?? 5} bonus on your first card`}. Change, pause or stop any time.</p>
</section>`;
  }
  const state =
    mo.status === "paused"
      ? `<span class="pill off">paused</span>`
      : mo.status === "past_due"
        ? `<span class="pill bad">last charge failed: update your card</span>`
        : `<span class="pill">${mo.nextChargeOn ? `next on ${escapeHtml(mo.nextChargeOn)}` : "on"}</span>`;
  const ask = v.monthlyAsk && v.monthlyAsk !== mo.amountUsd ? v.monthlyAsk : mo.amountUsd;
  return `<section class="card feat">
<h2>Monthly top-up: ${escapeHtml(m(mo.amountUsd))} a month ${state}</h2>
<div class="acts"><form method="post" action="/billing"><input type="hidden" name="op" value="monthly"><input type="hidden" name="act" value="set">
${amount(ask, "Amount")}
<button type="submit" class="pri">${mo.status === "paused" ? "Resume" : "Change"}</button></form>
${mo.status === "paused" ? "" : op("pause", "Pause")}${op("stop", "Stop")}</div>
</section>`;
}

// ---------- The founder's money (finances.ts) ----------

/** Micro-dollars as "$1.27" (to the cent; "-$" below zero). */
const um = (micros: number) => `${micros < 0 ? "-" : ""}$${(Math.round(Math.abs(micros) / 10_000) / 100).toFixed(2)}`;
const billingLink = (c: FinCompany | null, extra = "") => `/billing${c ? `?company=${encodeURIComponent(c.slug)}${extra ? "&" + extra : ""}` : extra ? "?" + extra : ""}`;
const nameOf = (f: Finances, id: string | null) => (id === null ? "Other" : [...f.companies, ...(f.paidFor ?? [])].find((c) => c.id === id)?.name ?? "Other");
/** "$1.27/mo · $11.00/yr", or "—" */
const feesText = (monthMicros: number, yearMicros: number) =>
  [monthMicros ? `${um(monthMicros)}/mo` : "", yearMicros ? `${um(yearMicros)}/yr` : ""].filter(Boolean).join(" · ") || "—";
const salesText = (list: { currency: string; amount: number }[]) => (list.length ? list.map((s) => escapeHtml(moneyText(s.amount, s.currency))).join(" + ") : "—");
const th = (cols: string[]) => `<tr>${cols.map((c) => `<th>${escapeHtml(c)}</th>`).join("")}</tr>`;
/** The earliest next charge of recurring items (fees only) */
const nextOf = (items: Recurring[]) => items.filter((r) => r.counted && r.next).sort((a, b) => (a.next! < b.next! ? -1 : a.next! > b.next! ? 1 : 0))[0] ?? null;

/** The company: on /billing a picker (all companies, or one: its page),
 *  " · EU" after a company stored in the EU (eu: their ids);
 *  on a company's page its name, × back to all. */
function companyBar(f: Finances, eu?: string[]): string {
  if (f.company) return `<div class="cos"><span class="co"><span>${escapeHtml(f.company.name)}</span><a href="/billing" aria-label="All companies" title="All companies">×</a></span></div>`;
  if (!f.companies.length) return "";
  const sorted = [...f.companies].sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }) || (a.slug < b.slug ? -1 : 1));
  return `<form class="cos" method="get" action="/billing"><select name="company" aria-label="Company"><option value="" selected>All companies</option>${sorted.map((c) => `<option value="${escapeHtml(c.slug)}">${escapeHtml(c.name)}${eu?.includes(c.id) ? " · EU" : ""}${c.paidBy ? ` (${escapeHtml(c.paidBy)} pays)` : ""}</option>`).join("")}</select><noscript><button type="submit" class="sec sm">Go</button></noscript></form>
<script>${COMPANY_PICK_SCRIPT}</script>`;
}

/** What needs the founder: one box, a line each. At the top what isn't
 *  about a recurring item; Recurring's own inside it (recurring: true). */
function alertsHTML(f: Finances, recurring = false): string {
  const alerts = f.alerts.filter((a) => !!a.recurring === recurring);
  if (!alerts.length) return "";
  const lines = alerts.slice(0, 8).map((a) => `<li>${!f.company && a.companyId ? `<b>${escapeHtml(nameOf(f, a.companyId))}</b> ` : ""}${escapeHtml(a.text)}</li>`);
  if (alerts.length > 8) lines.push(`<li>and ${alerts.length - 8} more</li>`);
  return `<div class="msg warn"><ul>${lines.join("")}</ul></div>`;
}

/** Others' companies the founder pays for: on to that page (payer-routes.ts) */
function paidForHTML(f: Finances): string {
  if (!f.paidFor?.length) return "";
  return `<p class="muted">You pay for ${f.paidFor.map((c) => `<a href="/pay/${encodeURIComponent(c.id)}">${escapeHtml(c.name)}</a>`).join(", ")}.</p>`;
}

/** The charts' links: a month's page of the account or of one company, its CSV */
export const chartLinks = (c: FinCompany | null): ChartLinks => ({ month: (m) => billingLink(c, `month=${m}`), csv: billingLink(c, "csv=1") });

const STATE_PILL: Record<Recurring["state"], string> = {
  on: "",
  paid: ` <span class="pill">paid</span>`,
  off: ` <span class="pill off">off</span>`,
  failed: ` <span class="pill bad">failed</span>`,
  paused: ` <span class="pill off">paused</span>`
};

/** Recurring's Edit with AI: the dashboard's Delete menu (promptMenu),
 *  asking the founder's AI to change what is listed */
function recurringPrompt(f: Finances): string {
  const of = (r: Recurring) => {
    const c = r.companyId ? [...f.companies, ...(f.paidFor ?? [])].find((x) => x.id === r.companyId) : null;
    return r.kind === "monthly" ? "the monthly top-up" : f.company || !c ? r.what : `${r.what} (${c.name}, ${c.slug})`;
  };
  const items = f.recurring.map(of).join(", ");
  return f.company ? `Change the recurring costs of my company ${f.company.name} (${f.company.slug}): ${items}.` : `Change my recurring costs: ${items}.`;
}

/** Every item charged again: domains (a year), numbers (a month), the
 *  monthly top-up (the account's). The total: fees a month
 *  and fees a year side by side, never a year spread over months (a
 *  renewal is charged in full on its own day). Folded: one line with the
 *  fees (and how many warnings), the warnings and the table inside; Edit
 *  with AI at its top right. */
function recurringHTML(f: Finances): string {
  if (!f.recurring.length) return "";
  const all = !f.company;
  const t = recurringTotals(f.recurring);
  const rows = f.recurring.map((r) => {
    // A failed domain renewal: the domain page's routes, renew (startRenewal: the wallet, else Stripe's page) or auto-renew off (the owner's choice)
    const api = r.companyId ? `/api/company/${encodeURIComponent(r.companyId)}/registrations/${encodeURIComponent(r.what)}` : "";
    const retry =
      r.retry && api
        ? ` <form method="post" action="${api}/renew" class="inl"><button type="submit" class="sec sm">Retry</button></form> <form method="post" action="${api}/auto-renew" class="inl"><input type="hidden" name="on" value="0"><button type="submit" class="link">Let it end</button></form>`
        : "";
    const what = `${escapeHtml(r.what)}${r.kind === "monthly" ? " <small>into the wallet</small>" : ""}${STATE_PILL[r.state]}${r.note ? ` <small>${escapeHtml(r.note)}</small>` : ""}${retry}`;
    const price = r.usdMicros === null ? "—" : `${um(r.usdMicros)}/${r.per === "month" ? "mo" : "yr"}`;
    return `<tr><td>${what}</td>${all ? `<td>${r.companyId ? escapeHtml(nameOf(f, r.companyId)) : ""}</td>` : ""}<td>${price}</td><td>${r.next ? escapeHtml(r.next) : "—"}</td></tr>`;
  });
  const total = t.monthMicros || t.yearMicros ? `<tr class="tot"><td>Fees</td>${all ? "<td></td>" : ""}<td class="w">${feesText(t.monthMicros, t.yearMicros)}</td><td></td></tr>` : "";
  const fees = t.monthMicros || t.yearMicros ? ` · ${escapeHtml(feesText(t.monthMicros, t.yearMicros))}` : "";
  const warns = f.alerts.filter((a) => a.recurring).length;
  const pill = warns ? ` <span class="pill bad">${warns} ${warns === 1 ? "warning" : "warnings"}</span>` : "";
  const ai = promptMenu({ message: recurringPrompt(f), label: "Edit with AI", summary: `Edit with AI${CHEVRON}`, cls: "ai" });
  return `<section class="card rec"><details class="pays"><summary>Recurring${fees}${pill}</summary>${alertsHTML(f, true)}<div class="tw"><table class="tight${all ? " co" : ""}">${th(["Item", ...(all ? ["Company"] : []), "Price", "Next charge"])}${rows.join("")}${total}</table></div></details>${ai}${ROUTINES_LINE}</section>
<script>${ROUTINES_SCRIPT}</script>`;
}

/** What the founder paid by card: one line, its rows inside (the wallet's
 *  use per day is the chart's). */
function historyHTML(f: Finances, now = Date.now()): string {
  if (!f.payments.length) return "";
  const all = !f.company;
  const month = new Date(now).toISOString().slice(0, 7);
  const mine = f.payments.filter((p) => p.at.startsWith(month));
  const cur = new Map<string, number>();
  for (const p of mine) cur.set(p.currency, (cur.get(p.currency) || 0) + p.amount);
  const sum = [...cur].map(([c, a]) => moneyText(a, c)).join(" + ");
  const rows = f.payments
    .map((p) => `<tr><td>${escapeHtml(p.at.slice(0, 10))} ${escapeHtml(p.what)}${all && p.companyId ? ` <small>${escapeHtml(nameOf(f, p.companyId))}</small>` : ""}</td><td>${escapeHtml(moneyText(p.amount, p.currency))}</td></tr>`)
    .join("");
  return `<section class="card"><details class="pays"><summary>Card payments · ${mine.length} this month${sum ? ` · ${escapeHtml(sum)}` : ""}</summary><table class="tight">${rows}</table><p class="note"><a href="${escapeHtml(billingLink(f.company, "csv=1"))}">CSV</a></p></details></section>`;
}

/** One company's page (/billing?company=<slug>): what it used, its sales
 *  and fees, money in, what recurs, its payments and wallet use. The
 *  wallet's controls are the account's: on /billing. */
export interface BillingCompanyView {
  email: string;
  /** The ids of their companies stored in the EU (eu-mark.ts) */
  eu?: string[];
  /** What waits on /approvals (the menu) */
  approvals: number;
  /** the founder's name and Google picture, for the menu */
  me?: Me;
  fin: Finances;
  /** Its month per day: paid, sold (daily-costs.ts) */
  daily?: DailyCharts | null;
  /** Live Stripe (stripe-connect.ts paymentsSummary): this month, all time */
  moneyIn?: { month: RevenueLine[]; all: RevenueLine[] } | null;
  now?: number;
}

/** "Agents buying in other apps" is one per person (agent-mandate.ts), on /account: one line here */
const agentPayLine = () => `<p class="muted">Agents buying: <a href="/account#agents-buying">on your account page</a></p>`;

export function billingCompanyHTML(v: BillingCompanyView, brand: Brand = DEFAULT_BRAND): string {
  const f = v.fin;
  const c = f.company!;
  const used = usedThisMonth(f.uses, v.now).get(c.id) || 0;
  const t = recurringTotals(f.recurring);
  const next = nextOf(f.recurring);
  const ads = f.adsSetAsideMicros;
  const summary = `<section class="card sum">
<div><span class="k">Used this month</span><b class="big">${um(used)}</b></div>
<dl class="stats${ads ? " four" : ""}">
<div><dt>Sales this month</dt><dd class="lines">${salesText(f.sales)}</dd></div>
<div><dt>Fees</dt><dd class="lines">${feesText(t.monthMicros, t.yearMicros).replace(" · ", "<br>")}</dd></div>
<div><dt>Next charge</dt><dd>${next ? escapeHtml(next.next!) : "—"}</dd></div>${ads ? `<div><dt>Set aside for ads</dt><dd>${um(ads)}</dd></div>` : ""}
</dl>
</section>`;
  return shell(
    `Billing: ${c.name} — ${brand.name}`,
    `<div class="head"><h1>${escapeHtml(c.name)}${euMark(v.eu?.includes(c.id))}</h1><p class="muted"><a href="/billing">All companies</a></p></div>
${companyBar(f, v.eu)}
${alertsHTML(f)}
${summary}
${dailyChartsHTML(v.daily, chartLinks(c))}
${moneyInHTML(v.moneyIn)}
${agentPayLine()}
${historyHTML(f)}
${recurringHTML(f)}`,
    brand,
    `<a href="${escapeHtml(billingLink(c, "csv=1"))}">CSV</a><a href="/pricing">Pricing</a>`,
    v.email,
    v.approvals,
    v.me ?? null
  );
}

/** Live sales through Stripe, per currency: sales, refunds (and lost
 *  disputes), our fee (≈ where some of it is the estimate), net. */
function moneyInHTML(mi: BillingCompanyView["moneyIn"]): string {
  if (!mi || !mi.all.length) return "";
  const many = mi.all.length > 1;
  const rows = mi.all.flatMap((a) => {
    const m = mi.month.find((x) => x.currency === a.currency);
    const cur = many ? ` <small>${escapeHtml(a.currency.toUpperCase())}</small>` : "";
    const cell = (n: number, est = false) => `${est ? "≈ " : ""}${escapeHtml(moneyText(n, a.currency))}`;
    return [
      `<tr><td>Sales${cur}</td><td>${cell(m?.gross ?? 0)}</td><td>${cell(a.gross)}</td></tr>`,
      `<tr><td>Refunds${cur}</td><td>${cell(m ? -(m.refunds + m.disputes) : 0)}</td><td>${cell(-(a.refunds + a.disputes))}</td></tr>`,
      `<tr><td>Our fee${cur}</td><td>${cell(m ? -m.fee : 0, !!m?.feeEstimated)}</td><td>${cell(-a.fee, a.feeEstimated)}</td></tr>`,
      `<tr class="tot"><td>Net${cur}</td><td>${cell(m?.net ?? 0, !!m?.feeEstimated)}</td><td>${cell(a.net, a.feeEstimated)}</td></tr>`
    ];
  });
  return `<section class="card"><h3>Money in<small>live, before Stripe's fees</small></h3><table class="tight">${th(["", "This month", "All time"])}${rows.join("")}</table></section>`;
}
