// /billing (mcp-account.ts handleBillingPage): the founder's stable billing
// address, on both brands: the card, the monthly top-up, auto-recharge and
// limits (POSTs to /billing, same-origin only: worker.ts). The site's look (public/pricing.html: paper and ink,
// the forest green, Georgia headings, rounded cards; light or dark with
// the system) in a stylesheet of its own; the secret link pages' headers
// (pages/mcp-secret.ts): no script (but the daily chart's tooltip, by its
// hash: BILLING_CHART_HEADERS), nothing from elsewhere, never framed or
// cached, no referrer; the form may go on to Stripe only.
// The founder's money (finances.ts) on the same page: every company they
// own (/billing), or one (/billing?company=<slug>: links, no script), and
// the history as CSV (/billing?csv=1, with &company= for one). A company
// stored in the EU has the EU mark (eu-mark.ts) on its chip and header.
import { escapeHtml } from "../../../platform/types";
import { DEFAULT_BRAND, type Brand } from "../../../platform/brand";
import { SECRET_PAGE_HEADERS } from "../../../mcp/pages/mcp-secret";
import { ACCOUNT_NAV_CSS, accountNav } from "../../../platform/pages/account-nav";
import { moneyText } from "../money";
import { USE_KINDS, recurringTotals, usedThisMonth, type FinCompany, type Finances, type Recurring } from "../finances";
import type { RevenueLine } from "../stripe-connect";
import type { DailyCosts } from "../daily-costs";
import { DAILY_CHART_CSS, DAILY_CHART_SCRIPT_HASH, dailyChartHTML } from "./daily-chart";
import { EU_MARK_CSS, euMark } from "../../../platform/pages/eu-mark";

/** The page's headers: the form posts here, and goes on to Stripe's
 *  Checkout or its billing portal (a 303). */
export const BILLING_PAGE_HEADERS: Record<string, string> = {
  ...SECRET_PAGE_HEADERS,
  "Content-Security-Policy": SECRET_PAGE_HEADERS["Content-Security-Policy"].replace(
    "form-action 'self'",
    "form-action 'self' https://checkout.stripe.com https://billing.stripe.com"
  )
};

/** /billing itself (all companies): the daily chart's one script, by its
 *  hash (pages/daily-chart.ts); every other billing page runs none. */
export const BILLING_CHART_HEADERS: Record<string, string> = {
  ...BILLING_PAGE_HEADERS,
  "Content-Security-Policy": BILLING_PAGE_HEADERS["Content-Security-Policy"].replace("default-src 'none';", `default-src 'none'; script-src '${DAILY_CHART_SCRIPT_HASH}';`)
};

const STYLE = `
:root{--paper:#f7f5ef;--ink:#14130f;--muted:#6b6a62;--forest:#2f5d46;--leaf:rgba(47,93,70,.08);--leaf-line:rgba(47,93,70,.28);--rule:rgba(20,19,15,.14);--card:#fffdf8;--amber:#b7791f;--warn:rgba(183,121,31,.1);--sans:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;--serif:Georgia,'Times New Roman',serif}
@media (prefers-color-scheme:dark){:root{--paper:#10120f;--ink:#ecebe5;--muted:#9a9a92;--forest:#8fc3a5;--leaf:rgba(143,195,165,.08);--leaf-line:rgba(143,195,165,.3);--rule:rgba(236,235,229,.16);--card:#171a16;--amber:#e3b55b;--warn:rgba(227,181,91,.1)}}
*{margin:0;padding:0;box-sizing:border-box}
html,body{background:var(--paper);color:var(--ink)}
body{font-family:var(--sans);font-size:15px;line-height:1.5;-webkit-font-smoothing:antialiased}
a{color:inherit;text-underline-offset:3px}
.wrap{width:100%;max-width:820px;margin:0 auto;padding:0 24px}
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
.sum small{display:block;font-size:12.5px;color:var(--amber);margin-top:2px}
.stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:18px}
.stats.four{grid-template-columns:repeat(4,minmax(0,1fr))}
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
.cos{display:flex;justify-content:flex-start;gap:6px;flex-wrap:wrap;margin:-8px 0 18px;padding:0}
.cos a{font-size:13px;padding:4px 12px;border:1px solid var(--rule);border-radius:999px;text-decoration:none;color:var(--muted);white-space:nowrap}
.cos a:hover{color:var(--ink);border-color:var(--muted)}
.cos a[aria-current]{background:var(--ink);border-color:var(--ink);color:var(--paper)}
.msg ul{list-style:none;display:grid;gap:2px}
h3 small a{color:var(--forest)}
footer{display:flex;gap:20px;flex-wrap:wrap;align-items:center;font-size:13px;color:var(--muted);padding:8px 0 40px}
footer form{display:inline}
footer a{color:var(--muted);text-underline-offset:2px}
@media (max-width:680px){
  .wrap{padding:0 18px}
  .sum{grid-template-columns:1fr;gap:16px}
  .stats,.stats.four{grid-template-columns:1fr 1fr}
  .grid{grid-template-columns:1fr}
  .card{padding:18px}
  td.w{white-space:normal}
  table.co td:nth-child(2),table.co th:nth-child(2){display:none}
}
@media (max-width:380px){.stats,.stats.four{grid-template-columns:1fr}}${DAILY_CHART_CSS}${EU_MARK_CSS}`;

/** A page in the site's look: the menu (account-nav.ts; brand none: the mark
 *  alone, email none: no Sign out), the body, a footer row. */
export function shell(title: string, body: string, brand: Brand | null, footer = "", email = "", approvals: number | null = null): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer"><title>${escapeHtml(title)}</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>${STYLE}${ACCOUNT_NAV_CSS}</style></head><body>
${accountNav({ current: "billing", email, brand, approvals })}
<main class="wrap">${body}</main>
<footer class="wrap">${footer}</footer>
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
  failed: { at: string; graceEndsAt: string | null } | null;
  paused: string | null;
  companies: { name: string; usd: number }[];
  statement: { month: string; costUsd: number; earnedUsd: number; netUsd: number } | null;
  /** Had the old plan: the link to its invoices */
  oldInvoices: boolean;
  /** The monthly top-up running (monthly-topup.ts), or null */
  monthly?: { amountUsd: number; status: string; nextChargeOn: string | null } | null;
  /** The amount filled in (the agent's propose, /pricing), USD */
  monthlyAsk?: number;
  monthlyMin?: number;
  monthlyMax?: number;
  bonusUsd?: number;
  /** Credit expiring in the next 30 days */
  expiring?: { usd: number; firstOn: string } | null;
  done?: string;
  /** The founder's money across their companies (finances.ts) */
  fin?: Finances;
  /** This month per day and company (daily-costs.ts) */
  daily?: DailyCosts | null;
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
  const bad = v.failed
    ? `<p class="msg warn">Your card was declined. ${v.paused ? "AI, outgoing calls and texts and bulk email are paused." : `Everything runs until ${escapeHtml((v.failed.graceEndsAt ?? "").slice(0, 10))}; ads are stopped.`} Pay below and it all goes on.</p>`
    : v.paused
      ? `<p class="msg warn">${escapeHtml(v.paused)}</p>`
      : "";
  const summary = `<section class="card sum">
<div><span class="k">Wallet</span><b class="big">${m(v.balanceUsd)}</b>${v.expiring ? `<small>${m(v.expiring.usd)} expires ${escapeHtml(v.expiring.firstOn)}</small>` : ""}</div>
<dl class="stats">
<div><dt>Free this month</dt><dd>${m(v.allowance.usedUsd)} of ${m(v.allowance.usd)}</dd>${bar(v.allowance.usedUsd, v.allowance.usd)}</div>
<div><dt>Spent this month</dt><dd>${m(v.spentUsd)} of ${m(v.monthlyLimitUsd)}</dd>${bar(v.spentUsd, v.monthlyLimitUsd)}</div>
<div><dt>Card</dt><dd>${v.card ? escapeHtml(v.card) : "none"}</dd></div>
</dl>
</section>`;
  const card = `<section class="card">
<h3>${v.card ? "Card and auto-recharge" : "Add a card"}</h3>
<form method="post" action="/billing"><input type="hidden" name="op" value="topup">
<div class="row"><span class="muted">${v.card ? "Top up" : "First top-up"}</span>${moneyInput(v.card ? "Pay (USD)" : "Pay and save a card (USD)", `name="amount" type="number" min="10" max="1000" value="20"`)}
<label class="check"><input type="checkbox" name="auto" value="1"${v.autoOn || !v.card ? " checked" : ""}> Auto-recharge: below $5, add $20</label></div>
<div class="row"><button type="submit"${v.card ? ` class="sec"` : ""}>${v.card ? "Pay" : "Add card"}</button></div>
</form>
${v.card ? `<div class="row"><span class="muted">Auto-recharge ${v.autoOn ? `on: below ${m(v.belowUsd)}, add ${m(v.amountUsd)}` : "off"}</span><span class="acts"><form method="post" action="/billing"><input type="hidden" name="op" value="auto"><input type="hidden" name="on" value="${v.autoOn ? "0" : "1"}"><button type="submit" class="sec sm">${v.autoOn ? "Turn off" : "Turn on"}</button></form></span></div>` : ""}
</section>`;
  const limits = `<section class="card">
<h3>Limits</h3>
<form method="post" action="/billing"><input type="hidden" name="op" value="limits">
<div class="kv"><span>Monthly limit</span>${moneyInput("Monthly limit (USD)", `name="monthly" type="number" min="0" max="${v.maxLimitUsd}" value="${v.monthlyLimitUsd}"`)}</div>
<div class="kv"><span>One purchase by your AI</span>${moneyInput("One purchase by your AI (USD)", `name="purchase" type="number" min="0" max="${v.maxLimitUsd}" value="${v.purchaseLimitUsd}"`)}</div>
<div class="row"><button type="submit" class="sec">Save limits</button></div></form>
</section>`;
  const companies = v.fin
    ? overviewHTML(v.fin, v.now)
    : v.companies.length
      ? `<section class="card"><h3>This month per company</h3><table>${v.companies.map((c) => row(c.name, m(c.usd))).join("")}</table></section>`
      : "";
  const statement = v.statement
    ? `<section class="card"><h3>Last month<small>${escapeHtml(v.statement.month)}</small></h3><table>${row("Cost", m(v.statement.costUsd))}${v.statement.earnedUsd ? row("Builder share", m(v.statement.earnedUsd)) + row("Net", m(v.statement.netUsd), "tot") : ""}</table></section>`
    : "";
  const usage = v.fin ? statement : companies && statement ? `<div class="grid">${companies}${statement}</div>` : companies || statement;
  const footer = `${v.oldInvoices ? `<form method="post" action="/billing"><input type="hidden" name="op" value="portal"><button type="submit" class="link">Old plan: invoices</button></form>` : ""}<a href="/pricing">Pricing</a>`;
  return shell(
    `Billing — ${brand.name}`,
    `<div class="head"><h1>Billing</h1><p class="muted">${escapeHtml(v.email)}</p></div>
${v.fin ? companyBar(v.fin, v.eu) : ""}
${v.done ? `<p class="msg">${escapeHtml(v.done)}</p>` : ""}${bad}${v.fin ? alertsHTML(v.fin) : ""}
${summary}
${dailyChartHTML(v.daily)}
${v.fin ? companies : ""}
${monthlyHTML(v)}
<div class="grid">${card}${limits}</div>
${v.fin ? recurringHTML(v.fin) + historyHTML(v.fin) + usage : usage}`,
    brand,
    footer,
    v.email,
    v.approvals
  );
}

/** The monthly top-up's part of /billing: what runs, or the form that
 *  starts it (the amount the agent proposed filled in). */
function monthlyHTML(v: BillingV3View): string {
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
    return `<section class="card feat">
<h2>Monthly top-up</h2>
<form method="post" action="/billing"><input type="hidden" name="op" value="monthly"><input type="hidden" name="act" value="set">
<div class="row">${amount(ask, "Add to your wallet each month")}<button type="submit" class="pri">Start ${escapeHtml(m(ask))} a month</button></div></form>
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

/** All, then each company the founder owns: links (no script); one
 *  stored in the EU (eu: their ids) with the EU mark, inside its link. */
function companyBar(f: Finances, eu?: string[]): string {
  if (!f.companies.length) return "";
  const a = (href: string, label: string, on: boolean, mark = "") => `<a href="${escapeHtml(href)}"${on ? ' aria-current="page"' : ""}>${escapeHtml(label)}${mark}</a>`;
  return `<nav class="cos" aria-label="Companies">${a("/billing", "All", !f.company)}${f.companies.map((c) => a(billingLink(c), c.name, f.company?.id === c.id, euMark(eu?.includes(c.id), { link: false }))).join("")}</nav>`;
}

/** What needs the founder: one box, a line each. */
function alertsHTML(f: Finances): string {
  if (!f.alerts.length) return "";
  const lines = f.alerts.slice(0, 8).map((a) => `<li>${!f.company && a.companyId ? `<b>${escapeHtml(nameOf(f, a.companyId))}</b> ` : ""}${escapeHtml(a.text)}</li>`);
  if (f.alerts.length > 8) lines.push(`<li>and ${f.alerts.length - 8} more</li>`);
  return `<div class="msg warn"><ul>${lines.join("")}</ul></div>`;
}

/** Per company: this month's wallet use, sales, fees, the next charge. */
function overviewHTML(f: Finances, now = Date.now()): string {
  if (!f.companies.length && !f.paidFor?.length) return "";
  const used = usedThisMonth(f.uses, now);
  const anySales = f.sales.length > 0;
  const rows = f.companies.map((c) => {
    const items = f.recurring.filter((r) => r.companyId === c.id);
    const t = recurringTotals(items);
    const next = nextOf(items);
    return `<tr><td><a href="${escapeHtml(billingLink(c))}">${escapeHtml(c.name)}</a>${c.paidBy ? ` <small>${escapeHtml(c.paidBy)} pays</small>` : ""}</td><td>${um(used.get(c.id) || 0)}</td>${anySales ? `<td>${salesText(f.sales.filter((s) => s.companyId === c.id))}</td>` : ""}<td class="w">${feesText(t.monthMicros, t.yearMicros)}</td><td>${next ? escapeHtml(next.next!) : "—"}</td></tr>`;
  });
  // Others' companies they pay for: on to that page (payer-routes.ts)
  for (const c of f.paidFor ?? []) rows.push(`<tr><td><a href="/pay/${encodeURIComponent(c.id)}">${escapeHtml(c.name)}</a> <small>you pay</small></td><td>${um(used.get(c.id) || 0)}</td>${anySales ? "<td></td>" : ""}<td></td><td></td></tr>`);
  const owned = new Set([...f.companies, ...(f.paidFor ?? [])].map((c) => c.id));
  const other = [...used.entries()].filter(([id]) => id === null || !owned.has(id)).reduce((a, [, n]) => a + n, 0);
  if (other > 0) rows.push(`<tr><td>Other</td><td>${um(other)}</td>${anySales ? "<td></td>" : ""}<td></td><td></td></tr>`);
  if (f.companies.length + (f.paidFor?.length ?? 0) > 1) {
    const mine = f.recurring.filter((r) => r.companyId !== null);
    const t = recurringTotals(mine);
    const all = [...used.values()].reduce((a, n) => a + n, 0);
    const next = nextOf(mine);
    const cur = new Map<string, number>();
    for (const s of f.sales) cur.set(s.currency, (cur.get(s.currency) || 0) + s.amount);
    rows.push(
      `<tr class="tot"><td>Total</td><td>${um(all)}</td>${anySales ? `<td>${salesText([...cur].map(([currency, amount]) => ({ currency, amount })))}</td>` : ""}<td class="w">${feesText(t.monthMicros, t.yearMicros)}</td><td>${next ? escapeHtml(next.next!) : "—"}</td></tr>`
    );
  }
  return `<section class="card"><h3>Companies<small>this month</small></h3><div class="tw"><table class="tight">${th(["Company", "Used", ...(anySales ? ["Sales"] : []), "Fees", "Next charge"])}${rows.join("")}</table></div></section>`;
}

const STATE_PILL: Record<Recurring["state"], string> = {
  on: "",
  paid: ` <span class="pill">paid</span>`,
  off: ` <span class="pill off">off</span>`,
  failed: ` <span class="pill bad">failed</span>`,
  paused: ` <span class="pill off">paused</span>`
};

/** Every item charged again: domains (a year), numbers (a month), the
 *  monthly top-up (the account's). The total: fees a month
 *  and fees a year side by side, never a year spread over months (a
 *  renewal is charged in full on its own day). */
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
  return `<section class="card"><h3>Recurring</h3><div class="tw"><table class="tight${all ? " co" : ""}">${th(["Item", ...(all ? ["Company"] : []), "Price", "Next charge"])}${rows.join("")}${total}</table></div></section>`;
}

/** What the founder paid, and what the wallet paid for, per month. */
function historyHTML(f: Finances): string {
  const all = !f.company;
  const csv = `<small><a href="${escapeHtml(billingLink(f.company, "csv=1"))}">CSV</a></small>`;
  const pays = f.payments.length
    ? `<section class="card"><h3>Payments${csv}</h3><table class="tight">${f.payments
        .map(
          (p) =>
            `<tr><td>${escapeHtml(p.at.slice(0, 10))} ${escapeHtml(p.what)}${all && p.companyId ? ` <small>${escapeHtml(nameOf(f, p.companyId))}</small>` : ""}</td><td>${escapeHtml(moneyText(p.amount, p.currency))}</td></tr>`
        )
        .join("")}</table></section>`
    : "";
  // One row per month (and company, across companies), its kinds in small
  const groups = new Map<string, { month: string; companyId: string | null; total: number; kinds: string[] }>();
  for (const u of f.uses) {
    const key = all ? `${u.month}|${u.companyId}` : u.month;
    const g = groups.get(key) ?? { month: u.month, companyId: u.companyId, total: 0, kinds: [] };
    g.total += u.usdMicros;
    g.kinds.push(`${USE_KINDS[u.kind] || u.kind} ${um(u.usdMicros)}`);
    groups.set(key, g);
  }
  const uses = groups.size
    ? `<section class="card"><h3>Wallet use${pays ? "" : csv}</h3><table class="tight">${[...groups.values()]
        .slice(0, 24)
        .map((g) => `<tr><td>${escapeHtml(g.month)}${all ? ` ${escapeHtml(nameOf(f, g.companyId))}` : ""} <small>${escapeHtml(g.kinds.join(", "))}</small></td><td>${um(g.total)}</td></tr>`)
        .join("")}</table></section>`
    : "";
  return pays && uses ? `<div class="grid">${pays}${uses}</div>` : pays || uses;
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
  fin: Finances;
  /** Live Stripe (stripe-connect.ts paymentsSummary): this month, all time */
  moneyIn?: { month: RevenueLine[]; all: RevenueLine[] } | null;
  now?: number;
  /** Open Access (app-open-pages.ts): this company's agents may buy credit
   *  in other companies' apps with the founder's saved card, up to this
   *  much (EUR) a month; 0: off. hasCard: a saved card to pay with. */
  agentPay?: { monthMaxEur: number; defaultEur: number; maxEur: number; consentedAt: string | null; hasCard: boolean; consent: string };
}

/** The switch for agents' top-ups in other companies' apps (op agentpay) */
function agentPayHTML(v: BillingCompanyView): string {
  const a = v.agentPay;
  if (!a) return "";
  const c = v.fin.company!;
  const on = a.monthMaxEur > 0;
  return `<section class="card">
<h3>Agents buying in other apps</h3>
<p class="muted">${escapeHtml(a.consent)}</p>
<form method="post" action="/billing"><input type="hidden" name="op" value="agentpay"><input type="hidden" name="company" value="${escapeHtml(c.slug)}">
<div class="kv"><span>A month at most (EUR)</span><input aria-label="A month at most (EUR)" name="eur" type="number" min="0" max="${a.maxEur}" step="1" value="${on ? a.monthMaxEur : a.defaultEur}"></div>
<div class="row"><span class="muted">${on ? `On since ${escapeHtml((a.consentedAt || "").slice(0, 10))}` : a.hasCard ? "Off" : "Off: needs a saved card (All companies)"}</span><span class="acts">${on ? `<button type="submit" name="act" value="off" class="sec sm">Turn off</button>` : ""}<button type="submit" name="act" value="on" class="sec sm"${a.hasCard ? "" : " disabled"}>${on ? "Save" : "Turn on"}</button></span></div>
</form>
</section>`;
}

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
${moneyInHTML(v.moneyIn)}
${agentPayHTML(v)}
${recurringHTML(f)}
${historyHTML(f)}`,
    brand,
    `<a href="${escapeHtml(billingLink(c, "csv=1"))}">CSV</a><a href="/pricing">Pricing</a>`,
    v.email,
    v.approvals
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
