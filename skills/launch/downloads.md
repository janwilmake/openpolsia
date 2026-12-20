# Sell a digital download

A PDF, a zip of templates, a course file, software with a licence key. The buyer ticks the withdrawal-waiver box, pays with Stripe Checkout, and gets a download link right away: on the thank-you page, and by email. Each link is signed, works 7 days, and an order has 5 downloads in all. The thank-you page makes a fresh link whenever the buyer opens it again.

## 1. Agree on it

With the founder: the product's name, the price, the file (their own; never one they may not sell), whether each order gets a licence key, and the downloads and days (default 5 and 7). Anything in an app folder that is text, an image, a font, a PDF or audio becomes one of its public pages: never upload the product there.

## 2. The file

It goes into the company files first: `uploadLink` for products/ and `curl -sS -T guide.pdf '<url>?path=guide.pdf'` (or `uploadFiles` for products/: the founder drops it). Then `copyFile` from products/guide.pdf to apps/shop/preview/products/guide.pdf. `listFiles` "apps/shop/preview/products/" shows it.

## 3. The app

Three files in apps/shop/ (a worker app: a saved card with a monthly top-up or auto-recharge). A goods shop (shop.md) is in apps/shop/ already? Then use apps/downloads/ and the app name "downloads" everywhere in this file, also in step 2: both in one app breaks the orders. Only the lines under "What you sell" change, and the text of index.html.

`apps/shop/openpolsia.json`:

```json
{"stripe": {"webhook": "/stripe/webhook", "events": ["checkout.session.completed", "checkout.session.async_payment_succeeded"]}}
```

`apps/shop/index.html` (the shop page; make it the founder's, keep the form). The box is never ticked in advance, and its words stay: they are the buyer's consent to start right away and their acknowledgement that the 14-day right of withdrawal ends with it (EU law for digital content). The app refuses a purchase without it.

```html
<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>The Freelance Pricing Guide</title>
<body style="font:18px/1.5 system-ui;max-width:36em;margin:3em auto;padding:0 1em">
<h1>The Freelance Pricing Guide</h1>
<p>What the buyer gets, in two lines.</p>
<form method="post" action="/buy">
  <p><label><input type="checkbox" name="waiver" value="yes" required>
  I want the download right away. I agree that delivery starts now and that I lose my 14-day right of withdrawal once it does.</label></p>
  <button type="submit">Buy for €19</button>
</form>
</body>
</html>
```

`apps/shop/index.js`:

```js
import { DurableObject } from "cloudflare:workers";
import { serveFiles } from "./__openpolsia.js";

// What you sell
const PRODUCT = {
  id: "guide", // short; keep it once sold
  name: "The Freelance Pricing Guide",
  file: "products/guide.pdf", // in env.FILES (the live app's: copyFile)
  amount: 1900, // in cents: 19.00
  currency: "eur",
  licence: false // true: each order gets a licence key
};
const SHOP = "Acme"; // the name the email comes from
const LINK_DAYS = 7; // a download link works this long
const MAX_DOWNLOADS = 5; // per order, all its links together
const WAIVER = "You agreed that the download starts right away and that your 14-day right of withdrawal ends when it does.";

export class App extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, session_id TEXT NOT NULL UNIQUE, email TEXT,
      product TEXT NOT NULL, amount INTEGER, currency TEXT, licence_key TEXT UNIQUE, waiver_at TEXT,
      downloads INTEGER NOT NULL DEFAULT 0, emailed_at TEXT, created_at TEXT NOT NULL)`);
    if (path === "/buy" && request.method === "POST") return this.buy(request, url);
    if (path === "/stripe/webhook" && request.method === "POST") return this.webhook(request);
    if (path === "/thanks") return this.thanks(url);
    if (path.startsWith("/download/")) return this.download(request, path.slice(10));
    if (path === "/licence" && PRODUCT.licence) return this.licence(url);
    return serveFiles(request);
  }

  async buy(request, url) {
    const form = await request.formData();
    if (form.get("waiver") !== "yes") return page(400, `<p>Please tick the box: the download starts right after payment.</p><p><a href="/">Back</a></p>`);
    const s = await stripe(this.env, "POST", "/v1/checkout/sessions", {
      mode: "payment",
      "line_items[0][quantity]": "1",
      "line_items[0][price_data][currency]": PRODUCT.currency,
      "line_items[0][price_data][unit_amount]": String(PRODUCT.amount),
      "line_items[0][price_data][product_data][name]": PRODUCT.name,
      "metadata[download]": PRODUCT.id,
      "metadata[withdrawal_waiver]": new Date().toISOString(),
      "metadata[origin]": url.origin,
      "custom_text[submit][message]": "You get the download right after payment. " + WAIVER,
      success_url: url.origin + "/thanks?session_id={CHECKOUT_SESSION_ID}",
      cancel_url: url.origin + "/"
    });
    if (!s.url) {
      console.error("checkout failed", JSON.stringify(s.error || s).slice(0, 300));
      return page(502, "<p>Checkout isn't available right now. Please try again in a minute.</p>");
    }
    return Response.redirect(s.url, 303);
  }

  async webhook(request) {
    const body = await request.text();
    if (!(await stripeSigned(body, request.headers.get("stripe-signature"), this.env.STRIPE_WEBHOOK_SECRET))) return new Response("bad signature", { status: 400 });
    const event = JSON.parse(body);
    const s = event.data.object;
    if (event.type.startsWith("checkout.session.") && s.payment_status === "paid" && s.metadata?.download === PRODUCT.id) {
      const order = this.save(s);
      // Stripe tries again later when the email failed
      if (!(await this.email(order, s.metadata.origin || new URL(request.url).origin))) return new Response("email failed", { status: 500 });
    }
    return new Response("ok");
  }

  // The buyer lands here after paying; the webhook may not be here yet
  async thanks(url) {
    const id = url.searchParams.get("session_id") || "";
    if (!/^cs_[A-Za-z0-9_]{1,250}$/.test(id)) return page(400, "<p>Open this page from the checkout.</p>");
    let order = this.order("session_id", id);
    if (!order) {
      const s = await stripe(this.env, "GET", "/v1/checkout/sessions/" + id);
      if (s.payment_status !== "paid" || s.metadata?.download !== PRODUCT.id) return page(200, "<p>Your payment is being confirmed. This page reloads in a few seconds.</p>", 5);
      await this.email(this.save(s), url.origin);
      order = this.order("session_id", id);
    }
    return page(200, `<h1>Thank you!</h1><p><a href="${await this.link(order, url.origin)}">Download ${esc(PRODUCT.name)}</a></p>` +
      (order.licence_key ? `<p>Your licence key: <code>${order.licence_key}</code></p>` : "") +
      `<p>The link works ${LINK_DAYS} days, ${MAX_DOWNLOADS} downloads in all. ${order.emailed_at ? "We emailed it to you too." : "Bookmark this page: it makes a new link when you come back."}</p><p>${WAIVER}</p>`);
  }

  // GET shows a button (mail scanners open links), POST sends the file
  async download(request, token) {
    const m = token.match(/^([a-f0-9]{32})\.(\d{10})\.([A-Za-z0-9_-]{43})$/);
    const order = m && (await verify(this.env, m[1] + "." + m[2], m[3])) ? this.order("id", m[1]) : null;
    if (!order) return page(404, "<p>This download link doesn't work. Use the link from your email or the thank-you page.</p>");
    if (Number(m[2]) < Date.now() / 1000) return page(410, "<p>This link has expired. Open the thank-you page from your email for a new one.</p>");
    const usedUp = page(410, "<p>All downloads of this order are used. Reply to your receipt email and we'll help.</p>");
    if (request.method !== "POST") {
      if (order.downloads >= MAX_DOWNLOADS) return usedUp;
      return page(200, `<h1>${esc(PRODUCT.name)}</h1><form method="post"><button type="submit">Download</button></form><p>${MAX_DOWNLOADS - order.downloads} of ${MAX_DOWNLOADS} downloads left.</p>`);
    }
    const sql = this.ctx.storage.sql;
    if (!sql.exec("UPDATE orders SET downloads = downloads + 1 WHERE id = ? AND downloads < ? RETURNING downloads", order.id, MAX_DOWNLOADS).toArray().length) return usedUp;
    const file = await this.env.FILES.get(PRODUCT.file);
    if (!file) {
      sql.exec("UPDATE orders SET downloads = downloads - 1 WHERE id = ?", order.id);
      console.error("The product file is missing: " + PRODUCT.file);
      return page(503, "<p>The download isn't ready. Please try again later.</p>");
    }
    const name = PRODUCT.file.split("/").pop();
    return new Response(file.body, { headers: { "Content-Type": file.contentType, "Content-Length": String(file.size), "Content-Disposition": `attachment; filename="${name}"`, "Cache-Control": "private, no-store" } });
  }

  // For software that checks its key: GET /licence?key=... gives {"valid": true}
  licence(url) {
    const key = (url.searchParams.get("key") || "").trim().toUpperCase();
    const valid = /^[A-Z0-9]{5}(-[A-Z0-9]{5}){3}$/.test(key) && !!this.order("licence_key", key);
    return Response.json({ valid }, { headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" } });
  }

  order(column, value) {
    return this.ctx.storage.sql.exec(`SELECT * FROM orders WHERE ${column} = ?`, value).toArray()[0] || null;
  }

  save(s) {
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO orders (id, session_id, email, product, amount, currency, licence_key, waiver_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      hex(crypto.getRandomValues(new Uint8Array(16))), s.id, s.customer_details?.email || s.customer_email || null, PRODUCT.id,
      s.amount_total ?? null, s.currency || null, PRODUCT.licence ? licenceKey() : null, s.metadata?.withdrawal_waiver || null, new Date().toISOString()
    );
    return this.order("session_id", s.id);
  }

  async link(order, origin) {
    const exp = Math.floor(Date.now() / 1000) + LINK_DAYS * 86400;
    return `${origin}/download/${order.id}.${exp}.${await sign(this.env, order.id + "." + exp)}`;
  }

  // Once per order, when the app can send email (env.RESEND_KEY). False: try again later
  async email(order, origin) {
    const sql = this.ctx.storage.sql;
    if (!this.env.RESEND_KEY || !order.email || order.emailed_at) return true;
    if (!sql.exec("UPDATE orders SET emailed_at = ? WHERE id = ? AND emailed_at IS NULL RETURNING id", new Date().toISOString(), order.id).toArray().length) return true;
    const text = [`Thank you for buying ${PRODUCT.name}.`, "", `Download it here (the link works ${LINK_DAYS} days, ${MAX_DOWNLOADS} downloads in all):`, await this.link(order, origin),
      ...(order.licence_key ? ["", "Your licence key: " + order.licence_key] : []), "", `A new link later: ${origin}/thanks?session_id=${order.session_id}`, "", WAIVER, "Questions? Reply to this email."].join("\n");
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + this.env.RESEND_KEY, "Content-Type": "application/json", "Idempotency-Key": "download-" + order.id },
      body: JSON.stringify({ from: `${SHOP} <onboarding@resend.dev>`, to: order.email, subject: "Your download: " + PRODUCT.name, text })
    });
    if (res.ok) return true;
    console.error("email failed", res.status, (await res.text()).slice(0, 300));
    sql.exec("UPDATE orders SET emailed_at = NULL WHERE id = ?", order.id);
    return false;
  }
}

async function stripe(env, method, path, params) {
  const res = await fetch("https://" + env.STRIPE_API_HOST + path, {
    method,
    headers: { Authorization: "Bearer " + env.STRIPE_KEY, ...(params ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
    body: params ? new URLSearchParams(params) : undefined
  });
  return res.json();
}

const enc = new TextEncoder();
const hmacKey = (raw, use) => crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, [use]);
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

// Stripe-Signature: t=<time>,v1=<HMAC-SHA256 of "<time>.<body>">, at most 5 minutes old
async function stripeSigned(body, header, secret) {
  const parts = String(header || "").split(",").map((p) => p.split("="));
  const t = parts.find(([k]) => k === "t")?.[1];
  if (!secret || !t || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const key = await hmacKey(enc.encode(secret), "verify");
  for (const [k, v] of parts) {
    if (k === "v1" && /^[0-9a-f]{64}$/.test(v) && (await crypto.subtle.verify("HMAC", key, Uint8Array.from(v.match(/../g), (x) => parseInt(x, 16)), enc.encode(t + "." + body)))) return true;
  }
  return false;
}

// Links are signed with a key made from the webhook secret: nothing to set up
async function linkKey(env, use) {
  const raw = await crypto.subtle.sign("HMAC", await hmacKey(enc.encode(env.STRIPE_WEBHOOK_SECRET), "sign"), enc.encode("download links"));
  return hmacKey(raw, use);
}
const sign = async (env, data) => b64url(await crypto.subtle.sign("HMAC", await linkKey(env, "sign"), enc.encode(data)));
const verify = async (env, data, sig) => crypto.subtle.verify("HMAC", await linkKey(env, "verify"), unb64url(sig), enc.encode(data));

function licenceKey() {
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return [...crypto.getRandomValues(new Uint8Array(20))].map((b) => abc[b % 32]).join("").match(/.{5}/g).join("-");
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(status, body, refresh) {
  const head = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="robots" content="noindex">${refresh ? `<meta http-equiv="refresh" content="${refresh}">` : ""}<title>${esc(PRODUCT.name)}</title>`;
  return new Response(`${head}<body style="font:18px/1.5 system-ui;max-width:36em;margin:3em auto;padding:0 1em">${body}`, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }
  });
}
```

## 4. Test in the preview

1. `deployApp` "shop", then `testApp` "/" (the page) and `testAppWrite` POST /buy, contentType application/x-www-form-urlencoded: body waiver=yes gives a 303 to checkout.stripe.com; an empty body gives 400.
2. `testAppWrite` {app: "shop", type: "checkout.session.completed", synthetic: true}: a paid event built from that checkout. Its answer names the session (cs_test_...).
3. `testApp` /thanks?session_id=<that id>: the page has the download link. `testApp` the link's path shows the Download button; `testAppWrite` POST to it sends the file (its content type, not HTML).
4. The orders: `queryAppDb` `SELECT email, downloads, licence_key, emailed_at, created_at FROM orders ORDER BY created_at DESC LIMIT 20`.
5. Show the founder the preview: they buy once with card 4242 4242 4242 4242 and get the file.

## 5. Live

1. `stripeStatus`: live payments ready (else `setupPayments` first, as in SKILL.md).
2. The file into the live app: `copyFile` from apps/shop/preview/products/guide.pdf to apps/shop/production/products/guide.pdf. `promoteApp` copies no files: copy again whenever the file changes. `listFiles` "apps/shop/production/products/" shows it.
3. `promoteApp` "shop" after the founder's yes, and give them the live address. A buy button on the website links to it.

## Email

The thank-you page is always the delivery: the buyer sees the link, the licence key and the waiver line there. Add `"email": true` to openpolsia.json as well: the app then gets env.RESEND_KEY and emails each buyer the link, the key, a link back to the thank-you page and the waiver confirmation, once per order. The preview emails the buyer too (an example.com address is logged, not sent); `appLogs emails` env preview shows it.

## After a sale

- A buyer who used all downloads: `changeAppData script` with apps/shop/scripts/more.sql, `UPDATE orders SET downloads = 0 WHERE email = 'buyer@example.com'` (preview first, then production).
- A refund is the founder's decision (`stripeWrite`, live: their confirm link). After it, stop the downloads the same way with `downloads = 1000`.
- A new version of the file: upload it again to products/, then `copyFile` to the preview and production. Buyers get the new one with their next download.
