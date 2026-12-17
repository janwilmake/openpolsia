# The books app: its code

The third file of the books (template.md has the other two). Copy it exactly.

## apps/books/index.js

```js
// The books: Stripe's balance transactions (the "stripe" cron, nightly, and
// the Refresh button), expenses the admins add, a page per month, a VAT
// overview per quarter, a CSV, and on the 1st last month's CSV by email
// ("monthly" cron). Only config.admins sign in. Not tax advice.
import { DurableObject } from "cloudflare:workers";
import { handleAuth, getUser } from "./__openpolsia.js";
import config from "./config.js";

const ADMINS = config.admins.map((a) => a.trim().toLowerCase());
const NOT_ADVICE = "An overview from your Stripe data and the expenses you added: not tax advice and not a tax return. Check it with your accountant or tax office.";
const PAGES_PER_SYNC = 20;
const KINDS = { charge: "sale", payment: "sale", refund: "refund", payment_refund: "refund", dispute: "dispute", dispute_reversal: "dispute", payout: "payout", payout_reversal: "payout", fee: "fee" };
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const money = (cents) => (Number(cents || 0) / 100).toFixed(2);
const cur = config.currency.toUpperCase();
const csvCell = (v) => {
  let s = String(v ?? "");
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = "'" + s; // no formulas; negative numbers stay numbers
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const cents = (v) => {
  const s = String(v ?? "").trim().replace(",", ".");
  return /^\d{1,9}(\.\d{1,2})?$/.test(s) ? Math.round(Number(s) * 100) : null;
};

// "2026-11" or "2026-Q4": its first day and the first day after it
function period(p) {
  let m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(p || "");
  if (m) return { name: p, from: `${p}-01`, to: next(Number(m[1]), Number(m[2]), 1) };
  m = /^(\d{4})-Q([1-4])$/.exec(p || "");
  if (m) return { name: p, from: `${m[1]}-${String(m[2] * 3 - 2).padStart(2, "0")}-01`, to: next(Number(m[1]), m[2] * 3 - 2, 3) };
  return null;
}
const next = (y, month, n) => new Date(Date.UTC(y, month - 1 + n, 1)).toISOString().slice(0, 10);

function page(title, body, status = 200) {
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>body{font:15px/1.45 system-ui,sans-serif;max-width:60em;margin:1.5em auto;padding:0 1em;color:#222}table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:.3em .5em;border-bottom:1px solid #eee}td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}input,select{font:inherit;padding:.25em;border:1px solid #bbb;border-radius:4px}button{font:inherit;padding:.3em .9em;border:0;border-radius:4px;background:#222;color:#fff;cursor:pointer}.note{color:#666;font-size:13px}</style>
<body>${body}<p class="note">${NOT_ADVICE}</p></body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html;charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-frame-options": "DENY" } });
}

function sameSite(request, url) {
  const origin = request.headers.get("origin");
  if (origin) return origin === url.origin;
  const site = request.headers.get("sec-fetch-site");
  return !site || site === "same-origin";
}

export class App extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS stripe_tx (id TEXT PRIMARY KEY, date TEXT NOT NULL, kind TEXT NOT NULL, type TEXT, amount INTEGER NOT NULL, fee INTEGER NOT NULL, net INTEGER NOT NULL, currency TEXT NOT NULL, description TEXT, source TEXT);
CREATE TABLE IF NOT EXISTS expense (id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL, supplier TEXT NOT NULL, description TEXT, category TEXT NOT NULL, amount INTEGER NOT NULL, vat INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL, receipt TEXT, created_at TEXT NOT NULL, by TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS books_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS stripe_tx_by_date ON stripe_tx (date);
CREATE INDEX IF NOT EXISTS expense_by_date ON expense (date)`);
  }

  async fetch(request) {
    const auth = await handleAuth(request, this.env, { name: config.business + " books", from: config.from, allowed: async (email) => ADMINS.includes(email) });
    if (auth) return auth;
    const url = new URL(request.url);
    const post = request.method === "POST";
    if (post && !sameSite(request, url)) return page("Books", "<p>Please use the forms on this site.</p>", 403);
    // Checked on every request: an address taken out of admins is out at once
    const user = (await getUser(request, this.env))?.email;
    if (!user || !ADMINS.includes(user)) return Response.redirect(`${url.origin}/auth/login?next=${encodeURIComponent(url.pathname + url.search)}`, 303);
    const p = url.pathname;
    if (p === "/" && !post) return this.home();
    if (p === "/refresh" && post) {
      const r = await this.syncStripe();
      return Response.redirect(`${url.origin}/?synced=${r.error ? "error" : r.added}`, 303);
    }
    if (p === "/expense" && post) return this.addExpense(request, url, user);
    let m = p.match(/^\/expense\/(\d+)\/delete$/);
    if (m && post) {
      const row = this.sql.exec("SELECT date FROM expense WHERE id = ?", Number(m[1])).toArray()[0];
      this.sql.exec("DELETE FROM expense WHERE id = ?", Number(m[1]));
      return Response.redirect(`${url.origin}/m/${row ? row.date.slice(0, 7) : ""}`, 303);
    }
    if (p === "/export.csv" && !post) {
      const per = period(url.searchParams.get("period"));
      return per ? this.csv(per) : page("Books", "<p>Which period? /export.csv?period=2026-11 or 2026-Q4</p>", 400);
    }
    m = p.match(/^\/(m|q)\/([0-9Q-]+)$/);
    const per = m && period(m[2]);
    if (per && !post) return m[1] === "m" ? this.month(per) : this.quarter(per);
    return page("Not found", `<p><a href="/">The books</a></p>`, 404);
  }

  // Every line of a period: Stripe's and the expenses, by date
  lines(per) {
    const tx = this.sql.exec("SELECT date, kind, description, amount, fee, net, currency, id FROM stripe_tx WHERE date >= ? AND date < ? ORDER BY date, id", per.from, per.to).toArray();
    const ex = this.sql.exec("SELECT * FROM expense WHERE date >= ? AND date < ? ORDER BY date, id", per.from, per.to).toArray();
    return { tx, ex };
  }

  totals(per) {
    const t = { sale: 0, refund: 0, dispute: 0, fee: 0, payout: 0, other: 0, fees: 0, net: 0, expenses: 0, expenseVat: 0 };
    for (const r of this.sql.exec("SELECT kind, SUM(amount) AS a, SUM(fee) AS f, SUM(net) AS n FROM stripe_tx WHERE date >= ? AND date < ? GROUP BY kind", per.from, per.to).toArray()) {
      t[r.kind] = (t[r.kind] || 0) + r.a;
      t.fees += r.f;
      if (r.kind !== "payout") t.net += r.n;
    }
    const e = this.sql.exec("SELECT COALESCE(SUM(amount), 0) AS a, COALESCE(SUM(vat), 0) AS v FROM expense WHERE date >= ? AND date < ?", per.from, per.to).toArray()[0];
    t.expenses = e.a;
    t.expenseVat = e.v;
    t.sales = t.sale + t.refund + t.dispute; // what buyers paid, less refunds and lost disputes
    const r = config.salesVatRate;
    t.salesVat = typeof r === "number" && r > 0 ? Math.round((t.sales * r) / (100 + r)) : null;
    return t;
  }

  home() {
    const months = this.sql.exec(`SELECT m FROM (SELECT substr(date, 1, 7) AS m FROM stripe_tx UNION SELECT substr(date, 1, 7) FROM expense) ORDER BY m DESC LIMIT 24`).toArray().map((r) => r.m);
    const now = new Date().toISOString().slice(0, 7);
    if (!months.includes(now)) months.unshift(now);
    const rows = months.map((m) => {
      const t = this.totals(period(m));
      const q = `${m.slice(0, 4)}-Q${Math.ceil(Number(m.slice(5)) / 3)}`;
      return `<tr><td><a href="/m/${m}">${m}</a></td><td class="n">${money(t.sales)}</td><td class="n">${money(-t.fees)}</td><td class="n">${money(-t.expenses)}</td><td class="n">${money(-t.payout)}</td><td><a href="/q/${q}">${q}</a></td></tr>`;
    }).join("");
    const last = this.sql.exec("SELECT value FROM books_meta WHERE key = 'synced_at'").toArray()[0]?.value;
    return page("Books", `<h1>${esc(config.business)}: books (${cur})</h1>
<table><tr><th>Month</th><th class="n">Sales</th><th class="n">Fees</th><th class="n">Expenses</th><th class="n">Paid out to the bank</th><th>VAT overview</th></tr>${rows}</table>
<form method="post" action="/refresh"><p><button>Read Stripe now</button> <span class="note">Read every night${last ? `; last ${esc(last.slice(0, 16).replace("T", " "))} UTC` : ""}.</span></p></form>
<form method="post" action="/auth/logout"><button>Sign out</button></form>`);
  }

  month(per) {
    const { tx, ex } = this.lines(per);
    const t = this.totals(per);
    const cats = config.categories.map((c) => `<option>${esc(c)}</option>`).join("");
    return page(per.name, `<p><a href="/">&larr; The books</a> &middot; <a href="/export.csv?period=${per.name}">CSV</a></p><h1>${per.name}</h1>
<p>Sales ${money(t.sales)} &middot; Stripe and OpenPolsia fees ${money(t.fees)} &middot; Expenses ${money(t.expenses)} (VAT ${money(t.expenseVat)}) &middot; Paid out ${money(-t.payout)} ${cur}</p>
<h2>Stripe</h2><table><tr><th>Date</th><th>Kind</th><th>What</th><th class="n">Amount</th><th class="n">Fee</th><th class="n">Net</th></tr>
${tx.map((r) => `<tr><td>${r.date}</td><td>${r.kind}</td><td>${esc(r.description || "")}</td><td class="n">${money(r.amount)}</td><td class="n">${money(-r.fee)}</td><td class="n">${money(r.net)}</td></tr>`).join("")}</table>
<h2>Expenses</h2><table><tr><th>Date</th><th>Supplier</th><th>What</th><th>Category</th><th class="n">Amount</th><th class="n">VAT</th><th></th></tr>
${ex.map((r) => `<tr><td>${r.date}</td><td>${esc(r.supplier)}</td><td>${esc(r.description || "")}${r.receipt ? `<br><span class="note">${esc(r.receipt)}</span>` : ""}</td><td>${esc(r.category)}</td><td class="n">${money(r.amount)}</td><td class="n">${money(r.vat)}</td><td><form method="post" action="/expense/${r.id}/delete" onsubmit="return confirm('Delete this expense?')"><button>Delete</button></form></td></tr>`).join("")}</table>
<h2>Add an expense</h2><form method="post" action="/expense"><input type="date" name="date" required value="${per.from}"> <input name="supplier" required placeholder="Supplier" maxlength="200"> <input name="description" placeholder="What" maxlength="300">
<select name="category">${cats}</select> <input name="amount" required placeholder="Paid, e.g. 12.10" inputmode="decimal" size="9"> <input name="vat" placeholder="VAT in it, e.g. 2.10" inputmode="decimal" size="9"> <input name="receipt" placeholder="Receipt or invoice no." maxlength="200"> <button>Add</button></form>`);
  }

  quarter(per) {
    const t = this.totals(per);
    const r = config.salesVatRate;
    const diff = t.salesVat === null ? null : t.salesVat - t.expenseVat;
    return page(`VAT ${per.name}`, `<p><a href="/">&larr; The books</a> &middot; <a href="/export.csv?period=${per.name}">CSV</a></p><h1>VAT overview ${per.name}</h1>
<table><tr><td>Sales (what buyers paid, less refunds), ${per.from} to before ${per.to}</td><td class="n">${money(t.sales)}</td></tr>
<tr><td>VAT on sales${typeof r === "number" && r > 0 ? ` (${r}% included in the prices)` : ""}</td><td class="n">${t.salesVat === null ? "not set (salesVatRate)" : money(t.salesVat)}</td></tr>
<tr><td>VAT on expenses</td><td class="n">${money(t.expenseVat)}</td></tr>
<tr><td><b>${diff === null ? "Difference" : diff >= 0 ? "VAT to pay" : "VAT to get back"}</b></td><td class="n"><b>${diff === null ? "-" : money(Math.abs(diff))}</b></td></tr>
<tr><td>Stripe and OpenPolsia fees (VAT on them differs by country)</td><td class="n">${money(t.fees)}</td></tr></table>
<p><b>${NOT_ADVICE}</b></p>`);
  }

  csv(per) {
    const { tx, ex } = this.lines(per);
    const rows = [
      ...tx.map((r) => [r.date, r.kind, r.description, "", money(r.amount), "", money(-r.fee), money(r.net), r.currency, r.id]),
      ...ex.map((r) => [r.date, "expense", [r.supplier, r.description].filter(Boolean).join(": "), r.category, money(-r.amount), money(-r.vat), "", money(-r.amount), r.currency, r.receipt || "expense " + r.id])
    ].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const out = [["date", "kind", "description", "category", "amount", "vat", "fee", "net", "currency", "reference"], ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n" + csvCell(NOT_ADVICE) + "\r\n";
    return new Response(out, { headers: { "content-type": "text/csv;charset=utf-8", "content-disposition": `attachment; filename="books-${per.name}.csv"`, "cache-control": "no-store" } });
  }

  async addExpense(request, url, user) {
    const f = await request.formData();
    const date = String(f.get("date") || "");
    const amount = cents(f.get("amount"));
    const vat = String(f.get("vat") || "").trim() ? cents(f.get("vat")) : 0;
    const supplier = String(f.get("supplier") || "").trim().slice(0, 200);
    const category = config.categories.includes(f.get("category")) ? f.get("category") : null;
    const errors = [];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date))) errors.push("a date");
    if (!supplier) errors.push("the supplier");
    if (!category) errors.push("a category");
    if (amount === null || amount === 0) errors.push("the amount paid, like 12.10");
    if (vat === null || (amount !== null && vat > amount)) errors.push("the VAT in it (at most the amount)");
    if (errors.length) return page("Books", `<p>Please give ${errors.join(", ")}. <a href="javascript:history.back()">Back</a></p>`, 400);
    this.sql.exec("INSERT INTO expense (date, supplier, description, category, amount, vat, currency, receipt, created_at, by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      date, supplier, String(f.get("description") || "").trim().slice(0, 300) || null, category, amount, vat, config.currency, String(f.get("receipt") || "").trim().slice(0, 200) || null, new Date().toISOString(), user);
    return Response.redirect(`${url.origin}/m/${date.slice(0, 7)}`, 303);
  }

  // Stripe's balance transactions since the last read (a day back, for late ones)
  async syncStripe() {
    if (!this.env.STRIPE_KEY) return console.error('Stripe is off: add "stripe": true to openpolsia.json'), { error: true, added: 0 };
    const meta = (key) => this.sql.exec("SELECT value FROM books_meta WHERE key = ?", key).toArray()[0]?.value || "";
    const setMeta = (key, value) => this.sql.exec("INSERT INTO books_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, String(value));
    const after = Math.max(0, Number(meta("stripe_after") || 0) - 86400);
    // Stripe lists newest first: a run that didn't reach the end goes on from where it stopped
    let start = meta("resume");
    let newest = Math.max(after, Number(meta("resume_newest") || 0));
    let added = 0;
    for (let i = 0; i < PAGES_PER_SYNC; i++) {
      const qs = new URLSearchParams({ limit: "100", "created[gte]": String(after), "expand[]": "data.source" });
      if (start) qs.set("starting_after", start);
      const res = await fetch(`https://${this.env.STRIPE_API_HOST}/v1/balance_transactions?${qs}`, { headers: { Authorization: "Bearer " + this.env.STRIPE_KEY } });
      const list = await res.json().catch(() => null);
      if (!res.ok || !Array.isArray(list?.data)) {
        console.error("Stripe balance transactions failed", res.status, JSON.stringify(list?.error?.message || list).slice(0, 200));
        return { error: true, added };
      }
      // On the founder's own Stripe account, shared by their solo companies
      // (this header names the company), only this company's: OpenPolsia
      // marks each row with whose payment it is (openpolsia_company; a
      // refund's or dispute's by its payment). Payouts are the founder's.
      const company = res.headers.get("openpolsia-company");
      for (const b of list.data) {
        newest = Math.max(newest, b.created);
        if (company && b.openpolsia_company !== company) continue;
        const kind = KINDS[b.reporting_category] || KINDS[b.type] || "other";
        const fresh = !this.sql.exec("SELECT 1 FROM stripe_tx WHERE id = ?", b.id).toArray().length;
        this.sql.exec(`INSERT INTO stripe_tx (id, date, kind, type, amount, fee, net, currency, description, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, fee = excluded.fee, net = excluded.net`,
          b.id, new Date(b.created * 1000).toISOString().slice(0, 10), kind, b.type, b.amount, b.fee || 0, b.net, b.currency, String(b.description || "").slice(0, 200) || null, typeof b.source === "string" ? b.source : b.source?.id || null);
        if (fresh) added++;
      }
      if (!list.has_more || !list.data.length) {
        start = "";
        break;
      }
      start = list.data[list.data.length - 1].id;
    }
    if (start) setMeta("resume_newest", newest); // more than PAGES_PER_SYNC pages: the next run goes on
    else setMeta("stripe_after", newest);
    setMeta("resume", start);
    setMeta("synced_at", new Date().toISOString());
    return { added };
  }

  // The crons: "stripe" every night; "monthly" on the 1st: last month's CSV by email
  async scheduled(event) {
    if (event.name === "stripe") return void (await this.syncStripe());
    if (event.name !== "monthly") return;
    await this.syncStripe();
    if (!this.env.RESEND_KEY) return console.error('Email is off: add "email": true to openpolsia.json');
    const d = new Date(event.scheduledTime || Date.now());
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
    const per = period(last);
    const t = this.totals(per);
    const csv = await this.csv(per).text();
    const text = [`${config.business}: the books for ${last} (${cur})`, "", `Sales: ${money(t.sales)}`, `Stripe and OpenPolsia fees: ${money(t.fees)}`, `Expenses: ${money(t.expenses)} (VAT in them: ${money(t.expenseVat)})`, `Paid out to the bank: ${money(-t.payout)}`, "", "Every line is in the attached CSV.", "", NOT_ADVICE].join("\n");
    const content = btoa(String.fromCharCode(...new TextEncoder().encode(csv)));
    for (const to of config.monthlyTo) {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: "Bearer " + this.env.RESEND_KEY, "Content-Type": "application/json", "Idempotency-Key": `books-${last}-${to}` },
        body: JSON.stringify({ from: config.from, to, subject: `${config.business}: the books for ${last}`, text, attachments: [{ filename: `books-${last}.csv`, content, content_type: "text/csv" }] })
      });
      if (!res.ok) console.error("monthly email failed", to, res.status, (await res.text()).slice(0, 200));
    }
  }
}
```
