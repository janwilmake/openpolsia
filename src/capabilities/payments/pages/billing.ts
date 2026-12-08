// /billing (mcp-account.ts handleBillingPage): the founder's stable billing
// address, on both brands. A subscriber goes straight on to Stripe's
// billing portal; on the free plan this page: the plan, its limits, one
// Subscribe button (a POST to /billing, same-origin only: worker.ts) and
// the pricing page. The site's look (public/pricing.html: paper and ink,
// the forest green, Georgia headings, rounded cards; light or dark with
// the system) in a stylesheet of its own; the secret link pages' headers
// (pages/mcp-secret.ts): no script, nothing from elsewhere, never framed
// or cached, no referrer; the form may go on to Stripe only.
import { escapeHtml } from "../../../platform/types";
import { DEFAULT_BRAND, brandText, type Brand } from "../../../platform/brand";
import { SECRET_PAGE_HEADERS } from "../../../mcp/pages/mcp-secret";
import { MARK } from "../../../platform/pages/site-kit";
import { PLAN_PRICE } from "../../../platform/paywall";

/** The page's headers: the form posts here, and goes on to Stripe's
 *  Checkout or its billing portal (a 303). */
export const BILLING_PAGE_HEADERS: Record<string, string> = {
  ...SECRET_PAGE_HEADERS,
  "Content-Security-Policy": SECRET_PAGE_HEADERS["Content-Security-Policy"].replace(
    "form-action 'self'",
    "form-action 'self' https://checkout.stripe.com https://billing.stripe.com"
  )
};

/** What the free plan has, in short lines (public/pricing.html says it in full). */
export const FREE_PLAN_LIMITS = [
  "Website and one static app",
  "Apps' use up to $1 a month",
  "20 emails a day per company",
  "2 Git repos, 100 MB of files"
];

// The pricing page's tokens (public/pricing.html), its card and button
// shapes; inline (the CSP allows inline styles only).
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
.stats dt{font-size:13px;color:var(--muted)}
.stats dd{font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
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
ul.ticks{list-style:none;margin:6px 0 18px;display:grid;gap:6px}
ul.ticks li{padding-left:22px;position:relative}
ul.ticks li:before{content:"\\2713";position:absolute;left:0;color:var(--forest)}
/* tables */
table{width:100%;border-collapse:collapse;font-size:14px}
td{padding:7px 0;border-bottom:1px solid var(--rule)}
tr:last-child td{border-bottom:0}
td+td{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap;padding-left:12px}
tr.tot td{font-weight:600}
footer{display:flex;gap:20px;flex-wrap:wrap;align-items:center;font-size:13px;color:var(--muted);padding:8px 0 40px}
footer form{display:inline}
footer a{color:var(--muted);text-underline-offset:2px}
@media (max-width:680px){
  .wrap{padding:0 18px}
  .sum{grid-template-columns:1fr;gap:16px}
  .stats{grid-template-columns:1fr 1fr}
  .grid{grid-template-columns:1fr}
  .card{padding:18px}
}
@media (max-width:380px){.stats{grid-template-columns:1fr}}`;

/** A page in the site's look: the brand (none: the mark alone), one link
 *  to the dashboard, the body, a footer row. */
function shell(title: string, body: string, brand: Brand | null, footer = ""): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer"><title>${escapeHtml(title)}</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>${STYLE}</style></head><body>
<div class="wrap"><nav><a class="brand" href="/">${MARK}${brand ? escapeHtml(brandText("Open Polsia", brand)) : ""}</a><div class="links"><a href="/dashboard">Dashboard</a></div></nav></div>
<main class="wrap">${body}</main>
<footer class="wrap">${footer}</footer>
</body></html>`;
}

/** The free plan's page for the signed-in founder. trialUsed: they had a
 *  subscription or a trial before (one trial per founder). */
export function billingPageHTML(email: string, brand: Brand = DEFAULT_BRAND, trialUsed = false, price = PLAN_PRICE): string {
  return shell(
    `Billing — ${brand.name}`,
    `<div class="head"><h1>Free plan</h1>
<p class="muted">${escapeHtml(email)}</p></div>
<section class="card">
<ul class="ticks">${FREE_PLAN_LIMITS.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul>
<form method="post" action="/billing"><button type="submit">Subscribe</button></form>
<p class="can">Company plan, ${trialUsed ? escapeHtml(price) : "3-day free trial"}. <a href="/pricing">Pricing</a></p>
</section>`,
    brand
  );
}

/** A one-line message (signed out, Stripe unavailable). */
export function billingMessageHTML(title: string, message: string): string {
  return shell(title, `<h1>${escapeHtml(title)}</h1><p class="muted">${escapeHtml(message)}</p><p class="can"><a href="/billing">Billing</a></p>`, null);
}

/** Pricing v3's billing page (mcp-account.ts handleBillingPage): the card
 *  and auto-recharge, both limits, this month, last month's statement;
 *  every change is the founder's own click (a same-origin POST). */
export interface BillingV3View {
  email: string;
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
  subscribed: boolean;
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
}

const usd = (n: number) => `$${n.toFixed(2)}`;
/** A thin bar: used of a total (full, amber from 90%) */
const bar = (used: number, total: number) => {
  const pct = total > 0 ? Math.min(100, Math.max(0, (used / total) * 100)) : used > 0 ? 100 : 0;
  return `<span class="bar${pct >= 90 ? " hi" : ""}"><i style="width:${Math.round(pct)}%"></i></span>`;
};
/** A number field with its $ in front (the label for screen readers) */
const moneyInput = (label: string, attrs: string) => `<label class="money" title="${escapeHtml(label)}">$<input ${attrs} aria-label="${escapeHtml(label)}"></label>`;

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
  const companies = v.companies.length ? `<section class="card"><h3>This month per company</h3><table>${v.companies.map((c) => row(c.name, m(c.usd))).join("")}</table></section>` : "";
  const statement = v.statement
    ? `<section class="card"><h3>Last month<small>${escapeHtml(v.statement.month)}</small></h3><table>${row("Cost", m(v.statement.costUsd))}${v.statement.earnedUsd ? row("Builder share", m(v.statement.earnedUsd)) + row("Net", m(v.statement.netUsd), "tot") : ""}</table></section>`
    : "";
  const usage = companies && statement ? `<div class="grid">${companies}${statement}</div>` : companies || statement;
  const footer = `${v.subscribed ? `<form method="post" action="/billing"><input type="hidden" name="op" value="portal"><button type="submit" class="link">Old plan: invoices</button></form>` : ""}<a href="/pricing">Pricing</a>`;
  return shell(
    `Billing — ${brand.name}`,
    `<div class="head"><h1>Billing</h1><p class="muted">${escapeHtml(v.email)}</p></div>
${v.done ? `<p class="msg">${escapeHtml(v.done)}</p>` : ""}${bad}
${summary}
${monthlyHTML(v)}
<div class="grid">${card}${limits}</div>
${usage}`,
    brand,
    footer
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
<p class="note">${v.card ? "On your saved card." : `Your card is saved on Stripe's page; $${v.bonusUsd ?? 5} bonus on your first card.`} Change, pause or stop any time.</p>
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
