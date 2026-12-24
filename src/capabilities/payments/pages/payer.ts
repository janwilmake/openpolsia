// /pay/<company> (payer-routes.ts): someone in the team accepts to pay for
// the company, or, once they do, sees what it costs them and their limit.
// The billing page's look and headers (no script).
import { escapeHtml } from "../../../platform/types";
import type { Brand } from "../../../platform/brand";
import { moneyInput, shell } from "./billing";
import { mandateBox } from "../agent-mandate";

export interface PayerPageView {
  email: string;
  companyId: string;
  name: string;
  /** Asked to pay, or paying */
  paying: boolean;
  /** The right they have now (an accept only counts for this one) */
  rightId: string;
  /** What the company's apps used (USD, before anything free), null: nothing counted */
  lastMonthUsd: number | null;
  thisMonthUsd: number | null;
  price: string;
  freeShared: string;
  limitUsd: number;
  limitMax: number;
  /** Their card, when it can pay (label); null: add one first */
  card: string | null;
  /** A saved card that only needs auto-recharge on (label) */
  saved: string | null;
  /** Back from Stripe, not confirmed yet */
  waiting: boolean;
  /** Paying: what they paid for this company, per month (USD), newest first */
  months: { month: string; usd: number }[];
  joined?: boolean;
  /** Joined by an invite: the steps for their own AI (start-flow.ts) */
  steps?: string | null;
  done?: string;
  problem?: string;
  graceDays: number;
}

const usd = (n: number | null) => (n === null ? "—" : `$${n.toFixed(2)}`);

export function payerPageHTML(v: PayerPageView, brand: Brand): string {
  const name = escapeHtml(v.name);
  const action = `/pay/${encodeURIComponent(v.companyId)}`;
  const kv = (k: string, val: string) => `<div class="kv"><span>${escapeHtml(k)}</span><b>${val}</b></div>`;
  const op = (o: string) => `<input type="hidden" name="op" value="${o}">`;
  const limit = moneyInput("Your monthly limit (USD)", `name="limit" type="number" min="1" max="${v.limitMax}" step="1" value="${v.limitUsd}" required`);
  const usage = `${kv("Its apps' use, last month", usd(v.lastMonthUsd))}${kv("Its apps' use, this month so far", usd(v.thisMonthUsd))}`;
  const what = `<section class="card">
${kv("You pay for", "what its apps use: hosting, databases, storage, AI, video calls, email")}
${kv("Price", escapeHtml(v.price))}
${kv("Not yours", "domains, phone numbers, ads")}
${v.paying ? "" : usage}
<p class="note">${escapeHtml(v.freeShared)}</p></section>`;
  const msgs = `${v.done ? `<p class="msg">${escapeHtml(v.done)}</p>` : ""}${v.problem ? `<p class="msg warn">${escapeHtml(v.problem)}</p>` : ""}`;
  const steps = v.steps ? `<p class="note"><a href="${escapeHtml(v.steps)}">Work on ${name} with your own AI</a></p>` : "";
  let body: string;
  if (v.paying) {
    body = `<div class="head"><h1>You pay for ${name}</h1><p class="muted">${escapeHtml(v.email)}</p></div>${msgs}${steps}
<section class="card">${usage}</section>
<div class="grid"><section class="card"><h3>Your limit</h3>
<form method="post" action="${action}">${op("limit")}<div class="row">${limit}<span class="muted">a month</span><button type="submit" class="sec">Save</button></div></form>
<p class="note">Reached: its apps pause until you raise it, or next month.</p></section>
<section class="card"><h3>You paid</h3>${v.months.length ? `<table>${v.months.map((m) => `<tr><td>${escapeHtml(m.month)}</td><td>${usd(m.usd)}</td></tr>`).join("")}</table>` : `<p class="muted">Nothing yet (booked once a day).</p>`}
<p class="note"><a href="/billing">Card, auto-recharge, invoices</a></p></section></div>
${what}
<details class="card"><summary>Stop paying</summary><form method="post" action="${action}" class="row">${op("stop")}<span class="muted">It then runs on its owner's wallet for ${v.graceDays} days.</span><button type="submit" class="sec sm">Stop paying</button></form></details>`;
  } else {
    const card = v.waiting
      ? `<section class="card feat"><h2>Your card</h2><p class="muted">Stripe confirms it in a moment. This page follows. <a href="${action}">Start over</a></p></section>`
      : `<section class="card feat"><h2>1. Your card</h2>
${v.saved ? `<form method="post" action="${action}">${op("auto")}<div class="row"><span class="muted">${escapeHtml(v.saved)}</span><button type="submit" class="pri">Use it, with auto-recharge</button></div></form>` : ""}
<form method="post" action="${action}">${op("card")}<div class="row"><span class="muted">First top-up</span>${moneyInput("First top-up (USD)", `name="amount" type="number" min="10" max="1000" value="10"`)}<button type="submit" class="${v.saved ? "sec" : "pri"}">${v.saved ? "Another card" : "Add card"}</button></div><div class="row">${mandateBox(brand)}</div></form>
<p class="note">Credit in your own wallet. Below $5 it adds $20 by itself, up to $100 a month. <a href="/billing">A fixed amount a month instead</a></p></section>
<p class="can">2. Then you set your limit and accept, here.</p>`;
    const accept = `<section class="card feat"><h2>Your monthly limit</h2>
<form method="post" action="${action}">${op("accept")}<input type="hidden" name="right" value="${escapeHtml(v.rightId)}"><div class="row">${limit}<span class="muted">a month, at most</span><button type="submit" class="pri">I'll pay for ${name}</button></div></form>
<p class="note">From now on, with your card (${escapeHtml(v.card || "")}). Not what it used before. Stop any time.</p></section>`;
    body = `<div class="head"><h1>Pay for ${name}?</h1><p class="muted">${escapeHtml(v.email)}</p></div>${v.joined ? `<p class="msg">You're in ${name}.</p>` : ""}${msgs}${steps}${what}${v.card ? accept : card}`;
  }
  return shell(`${v.name}: who pays`, `<style>details.card{margin-top:16px}summary{cursor:pointer;font-size:14px;color:var(--muted)}details form{margin-top:12px}.kv b{font-size:14px}.kv span{white-space:nowrap;margin-right:12px}section.card+.grid{margin-top:16px}.can{margin-left:4px}</style>${v.waiting && !v.card ? `<meta http-equiv="refresh" content="4">` : ""}${body}`, brand, "", v.email);
}
