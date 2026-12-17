# Customer portal

Customers sign in at /account (Google, Microsoft or a link by email) and see what they have with the company: orders, downloads, bookings from the app's own database, their Stripe invoices, and a button to Stripe's billing portal (cards, receipts, cancelling a subscription). Only addresses that have something in the portal can sign in.

Each app has its own database, so the portal goes into the app that holds the customers' data (the shop, the booking app). For Stripe only (subscriptions, invoices), a new app "account" with the index.js below and no sections.

## 1. Build it

1. apps/<app>/lib.js from lib.md and apps/<app>/portal.js below. Change only `PORTAL`: one section per table the customer should see, each a SELECT with one `?` (the customer's email, lowercase). Look at the app's tables first (`queryAppDb`, `SELECT name, sql FROM sqlite_master`). A column named link with a path on this site (a download's thank-you page, a booking's page) shows as an Open link.
2. index.js: the two marked lines into the app's own (or the whole file below for a new app). openpolsia.json: `"email": true` and `"auth": true`; the Stripe part ("stripe": true, or the webhook the app has) for invoices and the billing portal.
3. Stripe's billing portal needs its settings once per mode: `stripeWrite` POST /v1/billing_portal/configurations with business_profile[headline], features[invoice_history][enabled]=true, features[payment_method_update][enabled]=true and, for subscriptions, features[subscription_cancel][enabled]=true (test first; the live one waits for the founder's click).
4. `deployApp`, then `testApp` "/account" (a 303 to /auth/login) and `testAppWrite` POST /auth/email, contentType application/x-www-form-urlencoded, body email=<a customer's address from the preview's data; the preview really emails it, so use an example.com one>: `appLogs emails` env preview shows the link. The founder opens it and sees that customer's page.
5. `promoteApp` with the founder's yes. To sign every customer out (a leaked session, a lost laptop): `setAppEnabled` with enabled true and signOutUsers "production". A link to /account (My account) on the website and in the app's emails.

## apps/<app>/index.js

```js
import { DurableObject } from "cloudflare:workers";
import { serveFiles } from "./__openpolsia.js";
import { Portal } from "./portal.js";

export class App extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.portal = new Portal(ctx.storage.sql, env); // portal
  }

  async fetch(request) {
    const r = await this.portal.handle(request, new URL(request.url)); // portal: /auth/*, /account
    if (r) return r;
    return serveFiles(request);
  }
}
```

## apps/<app>/portal.js

```js
import { handleAuth, getUser } from "./__openpolsia.js";
import { page, esc, sameSite } from "./lib.js";

export const PORTAL = {
  name: "Acme Studio",
  from: "Acme Studio <hello@acme.example>",
  // One table each, from this app's database; ? is the customer's email
  sections: [
    { title: "Your orders", sql: "SELECT date(created_at) AS Date, product AS Product, printf('%.2f', amount / 100.0) AS Amount, '/thanks?session_id=' || session_id AS link FROM orders WHERE lower(email) = ? ORDER BY created_at DESC LIMIT 50" }
  ]
};

export class Portal {
  constructor(sql, env) {
    this.sql = sql;
    this.env = env;
  }

  rows(section, email) {
    try {
      return this.sql.exec(section.sql, email).toArray();
    } catch (e) {
      console.error(`portal: "${section.title}" failed: ${e.message}`);
      return [];
    }
  }

  async known(email) {
    return PORTAL.sections.some((s) => this.rows(s, email).length > 0) || (await this.customers(email)).length > 0;
  }

  async stripe(method, path, params) {
    const res = await fetch("https://" + this.env.STRIPE_API_HOST + path, {
      method,
      headers: { Authorization: "Bearer " + this.env.STRIPE_KEY, ...(params ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
      body: params ? new URLSearchParams(params) : undefined
    });
    const j = await res.json();
    if (j.error) console.error("stripe", path.split("?")[0], j.error.message);
    // On the founder's own Stripe account, shared by their solo companies:
    // which company this is (its customers carry it in openpolsia_company)
    this.company = res.headers.get("openpolsia-company");
    return j;
  }

  // The Stripe customers with exactly this email (on a shared account, only this company's)
  async customers(email) {
    if (!this.env.STRIPE_KEY) return [];
    const r = await this.stripe("GET", "/v1/customers?limit=10&email=" + encodeURIComponent(email));
    return (r.data || []).filter((c) => (c.email || "").toLowerCase() === email && (!this.company || c.metadata?.openpolsia_company === this.company));
  }

  // /auth/* (sign in: the platform's), /account, /account/billing; null for other paths
  async handle(request, url) {
    const auth = await handleAuth(request, this.env, { name: PORTAL.name, from: PORTAL.from, allowed: (email) => this.known(email) });
    if (auth) return auth;
    if (url.pathname !== "/account" && url.pathname !== "/account/billing") return null;
    const email = (await getUser(request, this.env))?.email;
    if (!email) return Response.redirect(url.origin + "/auth/login?next=%2Faccount", 303);
    const customers = await this.customers(email);
    if (url.pathname === "/account/billing") {
      if (request.method !== "POST" || !sameSite(request, url) || !customers.length) return Response.redirect(url.origin + "/account", 303);
      const s = await this.stripe("POST", "/v1/billing_portal/sessions", { customer: customers[0].id, return_url: url.origin + "/account" });
      return s.url ? Response.redirect(s.url, 303) : page("Billing", `<p>Billing isn't available right now. Please try again later.</p><p><a href="/account">Back</a></p>`, 503);
    }
    let body = `<h1>Your account</h1><p>${esc(email)}</p>`;
    for (const s of PORTAL.sections) body += `<h2>${esc(s.title)}</h2>${table(this.rows(s, email))}`;
    const invoices = [];
    for (const c of customers) invoices.push(...((await this.stripe("GET", `/v1/invoices?limit=24&customer=${encodeURIComponent(c.id)}`)).data || []));
    const shown = invoices.filter((i) => i.status !== "draft").map((i) => ({
      Date: new Date(i.created * 1000).toISOString().slice(0, 10),
      Invoice: i.number || "",
      Amount: new Intl.NumberFormat("en", { style: "currency", currency: i.currency }).format(i.total / 100),
      Status: i.status,
      link: i.hosted_invoice_url
    }));
    if (customers.length) body += `<h2>Invoices</h2>${table(shown)}<form method="post" action="/account/billing"><button>Payment details and subscriptions</button></form>`;
    body += `<form method="post" action="/auth/logout"><p><button>Sign out</button></p></form>`;
    return page("Your account", body);
  }
}

// Rows as a table; a column named link (a path here, or a Stripe page) is an Open link
function table(rows) {
  if (!rows.length) return "<p>Nothing yet.</p>";
  const cols = Object.keys(rows[0]).filter((c) => c !== "link");
  const link = (v) => (/^\/(?!\/)|^https:\/\/(invoice|pay|billing)\.stripe\.com\//.test(v || "") ? `<a href="${esc(v)}">Open</a>` : "");
  return `<table cellpadding="6"><tr>${cols.map((c) => `<th align="left">${esc(c)}</th>`).join("")}${"link" in rows[0] ? "<th></th>" : ""}</tr>${rows
    .map((r) => `<tr>${cols.map((c) => `<td>${esc(r[c])}</td>`).join("")}${"link" in r ? `<td>${link(r.link)}</td>` : ""}</tr>`)
    .join("")}</table>`;
}
```
