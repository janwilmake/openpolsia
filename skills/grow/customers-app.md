# Customer list: the app's code

The third file of the customer list (customers.md has the steps and the other two). Copy it exactly.

## apps/customers/index.js

```js
// The customer list: a row per person (by email) from Stripe payments (the
// "stripe" cron and Refresh), people added here and imports (runAppScript).
// Notes, the last contact, the next step and its date; the Due view, a CSV,
// and the Monday email ("digest" cron). Only config.admins sign in.
import { DurableObject } from "cloudflare:workers";
import { handleAuth, getUser } from "./__openpolsia.js";
import config from "./config.js";

const ADMINS = config.admins.map((a) => a.trim().toLowerCase());
const EMAIL = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]{2,}$/;
const PAGES_PER_SYNC = 10;
const OVERLAP_S = 7 * 86400; // refunds of the last week are picked up again
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const day = (iso) => (iso ? String(iso).slice(0, 10) : "");
const money = (cents, cur) => (cents / 100).toFixed(2) + " " + String(cur || "").toUpperCase();
const text = (v, max) => String(v ?? "").trim().slice(0, max);
const csvCell = (v) => {
  let s = String(v ?? "");
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // no formulas in a spreadsheet
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

function page(title, body, status = 200) {
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>body{font:15px/1.45 system-ui,sans-serif;max-width:64em;margin:1.5em auto;padding:0 1em;color:#222}table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:.35em .5em;border-bottom:1px solid #eee;vertical-align:top}th{font-weight:600}input,select,textarea{font:inherit;padding:.3em;border:1px solid #bbb;border-radius:4px}textarea{width:100%;box-sizing:border-box}button{font:inherit;padding:.3em .9em;border:0;border-radius:4px;background:#222;color:#fff;cursor:pointer}nav a{margin-right:1em}.due{color:#b00;font-weight:600}small,.muted{color:#666}form.inline{display:inline}</style>
<body>${body}</body></html>`;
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
    this.sql.exec(`CREATE TABLE IF NOT EXISTS person (email TEXT PRIMARY KEY, name TEXT, company TEXT, source TEXT, stage TEXT NOT NULL DEFAULT 'lead',
      first_seen TEXT NOT NULL, last_contact TEXT, next_step TEXT, next_date TEXT, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS payment (id TEXT PRIMARY KEY, email TEXT NOT NULL, amount INTEGER NOT NULL, refunded INTEGER NOT NULL DEFAULT 0, currency TEXT NOT NULL, description TEXT, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS note (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL, by TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS forgotten (email TEXT PRIMARY KEY, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS customers_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS payment_by_email ON payment (email);
CREATE INDEX IF NOT EXISTS note_by_email ON note (email);
CREATE TRIGGER IF NOT EXISTS person_forgotten BEFORE INSERT ON person WHEN EXISTS (SELECT 1 FROM forgotten WHERE email = NEW.email) BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER IF NOT EXISTS note_forgotten BEFORE INSERT ON note WHEN EXISTS (SELECT 1 FROM forgotten WHERE email = NEW.email) BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER IF NOT EXISTS payment_forgotten BEFORE INSERT ON payment WHEN EXISTS (SELECT 1 FROM forgotten WHERE email = NEW.email) BEGIN SELECT RAISE(IGNORE); END`);
  }

  async fetch(request) {
    const auth = await handleAuth(request, this.env, { name: config.business, from: config.from, allowed: async (email) => ADMINS.includes(email) });
    if (auth) return auth;
    const url = new URL(request.url);
    const post = request.method === "POST";
    if (post && !sameSite(request, url)) return page("Customers", "<p>Please use the forms on this site.</p>", 403);
    // Checked on every request: an address taken out of admins is out at once
    const user = (await getUser(request, this.env))?.email;
    if (!user || !ADMINS.includes(user)) return Response.redirect(`${url.origin}/auth/login?next=${encodeURIComponent(url.pathname + url.search)}`, 303);
    this.sql.exec("INSERT INTO customers_meta (key, value) VALUES ('origin', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", url.origin);
    const p = url.pathname;
    if (p === "/" && !post) return this.list(url);
    if (p === "/export.csv" && !post) return this.csv();
    if (p === "/add" && post) return this.add(request, url, user);
    if (p === "/refresh" && post) {
      const r = await this.syncStripe();
      return Response.redirect(`${url.origin}/?synced=${encodeURIComponent(r.error ? "error" : String(r.added))}`, 303);
    }
    const m = p.match(/^\/p\/([^/]+)(\/note|\/forget)?$/);
    if (m) {
      const email = decodeURIComponent(m[1]).toLowerCase();
      const row = this.sql.exec("SELECT * FROM person WHERE email = ?", email).toArray()[0];
      if (!row) return page("Not found", `<p>Nobody with that address. <a href="/">Back to the list</a></p>`, 404);
      if (!post) return m[2] ? Response.redirect(`${url.origin}/p/${encodeURIComponent(email)}`, 303) : this.person(row);
      return this.change(request, url, row, m[2] || "", user);
    }
    return page("Not found", `<p><a href="/">Back to the list</a></p>`, 404);
  }

  list(url) {
    const q = text(url.searchParams.get("q"), 100).toLowerCase();
    const stage = config.stages.includes(url.searchParams.get("stage")) ? url.searchParams.get("stage") : "";
    const due = url.searchParams.get("view") === "due";
    const today = new Date().toISOString().slice(0, 10);
    const where = ["1 = 1"];
    const args = [];
    if (q) {
      where.push("(person.email LIKE ? OR lower(person.name) LIKE ? OR lower(person.company) LIKE ?)");
      args.push(`%${q}%`, `%${q}%`, `%${q}%`);
    }
    if (stage) where.push("stage = ?"), args.push(stage);
    if (due) where.push("next_date IS NOT NULL AND next_date <= ?"), args.push(today);
    const rows = this.sql.exec(
      `SELECT person.*, (SELECT group_concat(t, ', ') FROM (SELECT printf('%.2f %s', SUM(amount - refunded) / 100.0, upper(currency)) AS t FROM payment WHERE payment.email = person.email GROUP BY currency)) AS paid
       FROM person WHERE ${where.join(" AND ")} ORDER BY ${due ? "next_date, " : ""}COALESCE(last_contact, first_seen) DESC LIMIT 500`, ...args).toArray();
    const total = this.sql.exec("SELECT COUNT(*) AS n FROM person").toArray()[0].n;
    const dueN = this.sql.exec("SELECT COUNT(*) AS n FROM person WHERE next_date IS NOT NULL AND next_date <= ?", today).toArray()[0].n;
    const synced = url.searchParams.get("synced");
    const body = `<h1>${esc(config.business)}: customers</h1>
<nav><a href="/">All (${total})</a><a href="/?view=due" class="${dueN ? "due" : ""}">Due (${dueN})</a>${config.stages.map((s) => `<a href="/?stage=${encodeURIComponent(s)}">${esc(s)}</a>`).join("")}<a href="/export.csv">CSV</a></nav>
${synced ? `<p class="muted">${synced === "error" ? "Stripe couldn't be read now; the logs say why." : `Stripe read: ${esc(synced)} new payment(s).`}</p>` : ""}
<form method="get" action="/"><input name="q" value="${esc(q)}" placeholder="Search name, email, company"> <button>Search</button></form>
<table><tr><th>Person</th><th>Stage</th><th>Source</th><th>Paid</th><th>Last contact</th><th>Next step</th></tr>
${rows.map((r) => `<tr><td><a href="/p/${encodeURIComponent(r.email)}">${esc(r.name || r.email)}</a>${r.name ? `<br><small>${esc(r.email)}</small>` : ""}${r.company ? `<br><small>${esc(r.company)}</small>` : ""}</td><td>${esc(r.stage)}</td><td>${esc(r.source)}</td><td>${esc(r.paid || "")}</td><td>${day(r.last_contact)}</td><td${r.next_date && r.next_date <= today ? ' class="due"' : ""}>${esc(r.next_step || "")} ${day(r.next_date)}</td></tr>`).join("")}
</table>${rows.length ? "" : "<p>Nobody here yet.</p>"}
<h2>Add a person</h2><form method="post" action="/add"><input name="email" type="email" required placeholder="Email"> <input name="name" placeholder="Name"> <input name="company" placeholder="Company"> <input name="source" placeholder="Where you met"> <button>Add</button></form>
${config.stripe ? `<form method="post" action="/refresh"><p><button>Read Stripe now</button> <small>Payments come in by themselves every hour.</small></p></form>` : ""}
<form method="post" action="/auth/logout"><button>Sign out</button></form>`;
    return page("Customers", body);
  }

  person(r) {
    const notes = this.sql.exec("SELECT * FROM note WHERE email = ? ORDER BY id DESC LIMIT 200", r.email).toArray();
    const pays = this.sql.exec("SELECT * FROM payment WHERE email = ? ORDER BY at DESC LIMIT 100", r.email).toArray();
    const path = `/p/${encodeURIComponent(r.email)}`;
    const body = `<p><a href="/">&larr; All customers</a></p><h1>${esc(r.name || r.email)}</h1>
<p>${esc(r.email)} &middot; from ${esc(r.source || "?")} &middot; first seen ${day(r.first_seen)}</p>
<form method="post" action="${path}"><table>
<tr><td>Name</td><td><input name="name" value="${esc(r.name)}" maxlength="200"></td></tr>
<tr><td>Company</td><td><input name="company" value="${esc(r.company)}" maxlength="200"></td></tr>
<tr><td>Stage</td><td><select name="stage">${config.stages.map((s) => `<option${s === r.stage ? " selected" : ""}>${esc(s)}</option>`).join("")}</select></td></tr>
<tr><td>Next step</td><td><input name="next_step" value="${esc(r.next_step)}" maxlength="300"> on <input type="date" name="next_date" value="${esc(r.next_date || "")}"></td></tr>
</table><button>Save</button></form>
<h2>Notes</h2><form method="post" action="${path}/note"><textarea name="text" rows="3" required maxlength="5000" placeholder="What happened, what they said"></textarea>
<label><input type="checkbox" name="contact" value="1" checked> This was a contact (sets the last contact to now)</label> <button>Add note</button></form>
${notes.map((n) => `<p><small>${day(n.at)} &middot; ${esc(n.by)}</small><br>${esc(n.text).replace(/\n/g, "<br>")}</p>`).join("")}
${pays.length ? `<h2>Payments</h2><table>${pays.map((x) => `<tr><td>${day(x.at)}</td><td>${money(x.amount, x.currency)}${x.refunded ? ` (${money(x.refunded, x.currency)} refunded)` : ""}</td><td>${esc(x.description || "")}</td></tr>`).join("")}</table>` : ""}
<h2>Forget</h2><form method="post" action="${path}/forget" onsubmit="return confirm('Delete this person and their notes here?')"><p><small>Deletes the row, notes and payment rows here; Stripe doesn't add them again.</small> <button>Forget ${esc(r.email)}</button></p></form>`;
    return page(r.name || r.email, body);
  }

  async change(request, url, r, what, user) {
    const form = await request.formData();
    const now = new Date().toISOString();
    const back = `${url.origin}/p/${encodeURIComponent(r.email)}`;
    if (what === "/forget") {
      this.ctx.storage.transactionSync(() => {
        for (const t of ["person", "note", "payment"]) this.sql.exec(`DELETE FROM ${t} WHERE email = ?`, r.email);
        this.sql.exec("INSERT OR REPLACE INTO forgotten (email, at) VALUES (?, ?)", r.email, now);
      });
      return Response.redirect(url.origin + "/", 303);
    }
    if (what === "/note") {
      const t = text(form.get("text"), 5000);
      if (t) {
        this.sql.exec("INSERT INTO note (email, text, at, by) VALUES (?, ?, ?, ?)", r.email, t, now, user);
        if (form.get("contact") === "1") this.sql.exec("UPDATE person SET last_contact = ?, updated_at = ? WHERE email = ?", now, now, r.email);
      }
      return Response.redirect(back, 303);
    }
    const stage = config.stages.includes(form.get("stage")) ? form.get("stage") : r.stage;
    const date = String(form.get("next_date") || "");
    this.sql.exec("UPDATE person SET name = ?, company = ?, stage = ?, next_step = ?, next_date = ?, updated_at = ? WHERE email = ?",
      text(form.get("name"), 200) || null, text(form.get("company"), 200) || null, stage, text(form.get("next_step"), 300) || null, /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null, now, r.email);
    return Response.redirect(back, 303);
  }

  async add(request, url, user) {
    const form = await request.formData();
    const email = text(form.get("email"), 200).toLowerCase();
    if (!EMAIL.test(email)) return page("Customers", `<p>That isn't an email address. <a href="/">Back</a></p>`, 400);
    const now = new Date().toISOString();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM forgotten WHERE email = ?", email); // added again by hand: on purpose
      this.sql.exec("INSERT INTO person (email, name, company, source, stage, first_seen, updated_at) VALUES (?, ?, ?, ?, 'lead', ?, ?) ON CONFLICT(email) DO NOTHING",
        email, text(form.get("name"), 200) || null, text(form.get("company"), 200) || null, text(form.get("source"), 100) || "added by " + user, now, now);
    });
    return Response.redirect(`${url.origin}/p/${encodeURIComponent(email)}`, 303);
  }

  csv() {
    const rows = this.sql.exec(`SELECT person.*, (SELECT COALESCE(SUM(amount - refunded), 0) FROM payment WHERE payment.email = person.email) AS paid_cents,
      (SELECT group_concat(DISTINCT upper(currency)) FROM payment WHERE payment.email = person.email) AS currency FROM person ORDER BY first_seen`).toArray();
    const cols = ["email", "name", "company", "stage", "source", "first_seen", "last_contact", "next_step", "next_date", "paid_cents", "currency"];
    const out = [cols.join(","), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(","))].join("\r\n") + "\r\n";
    return new Response(out, { headers: { "content-type": "text/csv;charset=utf-8", "content-disposition": 'attachment; filename="customers.csv"', "cache-control": "no-store" } });
  }

  // Stripe's successful payments since the last read (a week back, for refunds), newest first
  async syncStripe() {
    if (!config.stripe) return { added: 0 };
    if (!this.env.STRIPE_KEY) return console.error('Stripe is off: add "stripe": true to openpolsia.json'), { error: true, added: 0 };
    const meta = (key) => this.sql.exec("SELECT value FROM customers_meta WHERE key = ?", key).toArray()[0]?.value || "";
    const setMeta = (key, value) => this.sql.exec("INSERT INTO customers_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, String(value));
    const after = Math.max(0, Number(meta("stripe_after") || 0) - OVERLAP_S);
    let added = 0;
    // Stripe lists newest first: a run that didn't reach the end goes on from where it stopped
    let start = meta("resume");
    let newest = Math.max(Number(meta("stripe_after") || 0), Number(meta("resume_newest") || 0));
    for (let i = 0; i < PAGES_PER_SYNC; i++) {
      const qs = new URLSearchParams({ limit: "100", "created[gte]": String(after) });
      if (start) qs.set("starting_after", start);
      const res = await fetch(`https://${this.env.STRIPE_API_HOST}/v1/charges?${qs}`, { headers: { Authorization: "Bearer " + this.env.STRIPE_KEY } });
      const list = await res.json().catch(() => null);
      if (!res.ok || !Array.isArray(list?.data)) {
        console.error("Stripe charges failed", res.status, JSON.stringify(list?.error?.message || list).slice(0, 200));
        return { error: true, added };
      }
      for (const c of list.data) {
        newest = Math.max(newest, c.created);
        if (c.status !== "succeeded" || !c.paid) continue;
        const email = String(c.billing_details?.email || c.receipt_email || "").trim().toLowerCase();
        if (!EMAIL.test(email)) continue;
        const at = new Date(c.created * 1000).toISOString();
        this.ctx.storage.transactionSync(() => {
          const fresh = !this.sql.exec("SELECT 1 FROM payment WHERE id = ?", c.id).toArray().length;
          this.sql.exec(`INSERT INTO payment (id, email, amount, refunded, currency, description, at) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET refunded = excluded.refunded`, c.id, email, c.amount, c.amount_refunded || 0, c.currency, text(c.description, 200) || null, at);
          this.sql.exec(`INSERT INTO person (email, name, source, stage, first_seen, updated_at) VALUES (?, ?, 'stripe', 'customer', ?, ?)
            ON CONFLICT(email) DO UPDATE SET name = COALESCE(person.name, excluded.name), first_seen = MIN(person.first_seen, excluded.first_seen),
            stage = CASE WHEN person.stage IN ('lead', 'talking') THEN 'customer' ELSE person.stage END, updated_at = excluded.updated_at`,
            email, text(c.billing_details?.name, 200) || null, at, new Date().toISOString());
          if (fresh && this.sql.exec("SELECT 1 FROM payment WHERE id = ?", c.id).toArray().length) added++;
        });
      }
      if (!list.has_more || !list.data.length) {
        start = "";
        break;
      }
      start = list.data[list.data.length - 1].id;
    }
    if (start) setMeta("resume_newest", newest);
    else setMeta("stripe_after", newest);
    setMeta("resume", start);
    return { added };
  }

  // The crons: "stripe" every hour, "digest" on Mondays
  async scheduled(event) {
    if (event.name === "stripe") return void (await this.syncStripe());
    if (event.name !== "digest" || !config.digest) return;
    if (!this.env.RESEND_KEY) return console.error('Email is off: add "email": true to openpolsia.json');
    const end = new Date(Date.now() + 6 * 86400_000).toISOString().slice(0, 10);
    const due = this.sql.exec("SELECT email, name, next_step, next_date FROM person WHERE next_date IS NOT NULL AND next_date <= ? ORDER BY next_date LIMIT 100", end).toArray();
    if (!due.length) return;
    const origin = this.sql.exec("SELECT value FROM customers_meta WHERE key = 'origin'").toArray()[0]?.value || "";
    const lines = due.map((r) => `${r.next_date}  ${r.name ? `${r.name} <${r.email}>` : r.email}: ${r.next_step || "follow up"}`);
    for (const to of ADMINS) {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: "Bearer " + this.env.RESEND_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ from: config.from, to, subject: `Follow-ups this week: ${due.length}`, text: [...lines, "", origin ? origin + "/?view=due" : "Open the customer list."].join("\n") })
      });
      if (!res.ok) console.error("digest email failed", res.status, (await res.text()).slice(0, 200));
    }
  }
}
```
