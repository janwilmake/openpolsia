# Proposals with click-to-sign

A proposal page (scope, price, terms) that the client opens by a secret link. They type their full name, tick that they agree, and click Sign. The app stores the time, a hash of their IP address, their browser, and the SHA-256 of the exact text they signed; the page then shows the signed copy, and the client and the founder each get it by email. An optional deposit link (a Stripe payment link) shows after signing.

## Be honest about what this is

Say it to the founder in two lines before you build:

- This is a simple electronic signature (SES under the EU's eIDAS rules): valid for most service agreements and proposals between businesses, and the record shows who signed what and when. It is not an advanced or qualified signature (no identity check).
- For contracts the law wants in a stronger form (property, some employment and consumer-credit contracts, anything notarial) or a client who asks for it, use Docusign or PandaDoc: both have MCP servers the founder can connect to their Claude.

Templates, not legal advice: the founder checks the terms.

## 1. Agree on it

With the founder, never invented: the client's name and email, the title, the scope (a few lines), the price and currency (with or without VAT), a deposit or none, the terms (when work starts and ends, when the rest is paid, changes, ending the work), and the date it is valid until. Quotes and invoices through Stripe are in the launch skill (invoices.md); this is the agreement before them.

## 2. Build it

1. apps/proposals/lib.js from lib.md, the three files below; only proposals.js changes.
2. A deposit: a payment link (launch skill, payments.md: test mode first, then live with the founder's click) in `deposit.link`; leave it "" for none.
3. `deployApp` "proposals". The secret link: `queryAppDb` app "proposals" env preview, `SELECT id, token FROM link`, then <preview address>/p/<token>. `testApp` it (the proposal and the Sign form), and show it to the founder.
4. `promoteApp` "proposals" after their yes. The live link has its own token: the same query with env production, then <live address>/p/<token>. The founder sends it to the client, or you do with `sendMail` after their yes (when the client only contacted the founder elsewhere: with contactedVia, how, as the founder told you).
5. Signed? `queryAppDb` env production: `SELECT id, name, signed_at, doc_hash FROM signature`.

A new proposal: add it to `PROPOSALS`, deploy, promote, and get its token. Never change a proposal after sending it: an open page then refuses to sign (the text changed), and a signed one keeps the text that was signed.

## apps/proposals/openpolsia.json

```json
{"email": true}
```

## apps/proposals/proposals.js

```js
export const COMPANY = {
  name: "Acme Studio",
  email: "founder@acme.example", // gets a copy of every signed proposal
  from: "Acme Studio <hello@acme.example>"
};

// One entry per proposal; its id is short and never reused
export const PROPOSALS = [
  {
    id: "bakery-site",
    client: { name: "Bram de Vries", email: "bram@bakery.example" },
    title: "A new website for Bakery De Vries",
    scope: ["Five pages: home, menu, about, contact, order", "Menu and opening hours editable without AI", "Two rounds of changes"],
    price: { amount: 240000, currency: "EUR", note: "excluding VAT" }, // in cents
    deposit: { amount: 72000, link: "" }, // a payment link, or "" for none
    terms: ["Work starts when the deposit is paid and ends within 4 weeks.", "The rest is invoiced on delivery, payable within 14 days.", "Either side may end the work in writing; work done until then is paid."],
    validUntil: "2027-01-31"
  }
];
```

## apps/proposals/index.js

```js
import { DurableObject } from "cloudflare:workers";
import { COMPANY, PROPOSALS } from "./proposals.js";
import { page, esc, sameSite, sha256, ipHash, sendEmail, randomId } from "./lib.js";

const money = (cents, currency) => new Intl.NumberFormat("en", { style: "currency", currency }).format(cents / 100);
const today = () => new Date().toISOString().slice(0, 10);
// The text the client signs; its SHA-256 is the document hash
function docText(p) {
  return [p.title, "", `For: ${p.client.name} <${p.client.email}>`, `From: ${COMPANY.name}`, "", "Scope:", ...p.scope.map((s) => "- " + s), "",
    `Price: ${money(p.price.amount, p.price.currency)}${p.price.note ? " " + p.price.note : ""}`,
    ...(p.deposit?.amount ? [`Deposit on signing: ${money(p.deposit.amount, p.price.currency)}`] : []), "",
    "Terms:", ...p.terms.map((t) => "- " + t), "", `Valid until: ${p.validUntil}`].join("\n");
}
const docHtml = (text) => `<pre style="white-space:pre-wrap;font:inherit">${esc(text)}</pre>`;
const record = (s) => `Signed by ${s.name} on ${s.signed_at.slice(0, 19).replace("T", " ")} UTC, by typing their name and ticking "I agree".\nDocument SHA-256: ${s.doc_hash}`;

export class App extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS link (id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS signature (id TEXT PRIMARY KEY, name TEXT NOT NULL, signed_at TEXT NOT NULL, ip_hash TEXT NOT NULL, user_agent TEXT NOT NULL, doc_hash TEXT NOT NULL, doc TEXT NOT NULL)`);
    // A secret link per proposal: SELECT id, token FROM link
    for (const p of PROPOSALS) this.sql.exec("INSERT OR IGNORE INTO link (id, token) VALUES (?, ?)", p.id, randomId(16));
  }

  async fetch(request) {
    const url = new URL(request.url);
    const m = /^\/p\/([a-f0-9]{32})(\/sign)?$/.exec(url.pathname);
    const row = m && this.sql.exec("SELECT id FROM link WHERE token = ?", m[1]).toArray()[0];
    const p = row && PROPOSALS.find((x) => x.id === row.id);
    if (!p) return page("Not found", "<p>This link doesn't work. Please ask the sender for a new one.</p>", 404);
    const home = `/p/${m[1]}`;
    const signed = this.sql.exec("SELECT * FROM signature WHERE id = ?", p.id).toArray()[0];
    if (m[2]) return request.method === "POST" ? this.sign(request, url, p, home, signed) : Response.redirect(url.origin + home, 303);
    if (signed) {
      const deposit = p.deposit?.amount && /^https:\/\//.test(p.deposit.link || "") ? `<p><a href="${esc(p.deposit.link)}">Pay the deposit of ${money(p.deposit.amount, p.price.currency)}</a></p>` : "";
      return page(p.title, `${docHtml(signed.doc)}<p><b>${esc(record(signed)).replace("\n", "<br>")}</b></p>${deposit}<p>A copy was emailed to ${esc(p.client.email)}.</p>`);
    }
    const text = docText(p);
    if (p.validUntil < today()) return page(p.title, `${docHtml(text)}<p><b>This proposal expired on ${esc(p.validUntil)}.</b> Please ask ${esc(COMPANY.name)} for a new one.</p>`);
    return page(p.title, `${docHtml(text)}<form method="post" action="${home}/sign"><input type="hidden" name="hash" value="${await sha256(text)}">
<p><label>Your full name<br><input name="name" required maxlength="100" autocomplete="name"></label></p>
<p><label><input type="checkbox" name="agree" value="yes" required> I have read this proposal and agree to it. Typing my name and clicking Sign is my electronic signature.</label></p>
<p><button>Sign</button></p></form>`);
  }

  async sign(request, url, p, home, signed) {
    if (!sameSite(request, url)) return page(p.title, "<p>Please sign on the proposal's own page.</p>", 403);
    if (signed) return Response.redirect(url.origin + home, 303);
    const back = `<p><a href="${home}">Back to the proposal</a></p>`;
    if (p.validUntil < today()) return page(p.title, `<p>This proposal expired.</p>${back}`, 410);
    const form = await request.formData().catch(() => null);
    const name = String(form?.get("name") || "").trim().replace(/\s+/g, " ");
    if (form?.get("agree") !== "yes" || name.length < 2 || name.length > 100) return page(p.title, `<p>Please type your full name and tick the box.</p>${back}`, 400);
    const text = docText(p);
    const hash = await sha256(text);
    if (form.get("hash") !== hash) return page(p.title, `<p>This proposal changed since you opened it. Please read it again before you sign.</p>${back}`, 409);
    const saved = this.sql.exec("INSERT INTO signature (id, name, signed_at, ip_hash, user_agent, doc_hash, doc) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING *",
      p.id, name, new Date().toISOString(), await ipHash(this.sql, request), (request.headers.get("user-agent") || "").slice(0, 300), hash, text).toArray()[0];
    if (saved) {
      const body = `${text}\n\n${record(saved)}\n\nThe signed proposal: ${url.origin}${home}` + (p.deposit?.link ? `\nThe deposit: ${p.deposit.link}` : "");
      for (const to of [p.client.email, COMPANY.email]) await sendEmail(this.env, { from: COMPANY.from, to, subject: "Signed: " + p.title, text: body });
    }
    return Response.redirect(url.origin + home, 303);
  }
}
```
