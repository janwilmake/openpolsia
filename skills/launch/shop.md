# A shop for physical goods

The founder's own goods (ceramics, prints, coffee, clothing they make or buy in to sell): a catalogue page with a quantity per product, checkout with Stripe Checkout on the company's own Stripe account (the address and the shipping option there), stock that is held during checkout and counted when paid, an order email to the buyer and one to the founder, and an orders page where the founder marks orders shipped (the buyer gets an email with the tracking link). The app "shop": config.js, openpolsia.json and lib.js below, index.js in shop-app.md. Copy them exactly; change only config.js (and the texts in index.js when the shop isn't in English). A digital product is downloads.md instead.

Rules:

- Only goods the founder owns and sells themselves, shipped by them or their own carrier. OpenPolsia never buys, holds or resells goods. Nothing Stripe doesn't allow (https://stripe.com/legal/restricted-businesses: weapons, drugs, tobacco and the like): ask when in doubt.
- Products, prices, stock, shipping costs, delivery times and the price note (VAT) are the founder's: never invent or round them. Amounts are in cents, the price the buyer pays.
- The app reads prices from config.js only; the page's form sends quantities, never prices. Never change that.
- Shipping costs and delivery times show on the page before checkout; the button says "Order and pay"; the page links to the terms and the refund policy (legal.md). EU consumers can return goods within 14 days: never write that they can't.
- Refunds and cancelled orders are the founder's decision (a live refund waits for their click, payments.md).
- Worker app: the trial or the Company plan (`deployApp`'s paywall answer says how).

## Build and test

1. Ask the founder in one message: each product (name, one line, price, how many they have; none for made to order), the photos (their own: `uploadFiles` or `uploadLink` to apps/shop/images/), the countries they ship to, the shipping options with their prices and days, when orders ship, who gets the order emails and may open the orders page (their address from `whoami`), and whether prices include VAT (their words for the price note). Write the four files to apps/shop/ and fill in config.js.
2. The legal pages first when they aren't there (legal.md: terms, privacy, refunds with the goods variant, imprint); put their addresses in `legal`.
3. `deployApp` "shop". `testApp` "/" (the products, prices, shipping costs). `testAppWrite` POST /checkout with contentType application/x-www-form-urlencoded and body `qty_<id>=1` (for a product id in config): a 303 to checkout.stripe.com. An empty order gives 400, more than in stock 409.
4. `stripeTestEvent` {app: "shop", type: "checkout.session.completed", synthetic: true}: the order is paid. `queryAppDb` env preview `SELECT no, email, items, total, status FROM orders`; `appEmailLog` env preview shows the buyer's and the founder's emails (both go to the founder in the preview). `testApp` "/admin" gives a 303 to the sign-in (the founder signs in there).
5. `screenshotPage` app "shop" desktop and phone (the start-my-business skill's visual check), then show the founder the preview: they order once with card 4242 4242 4242 4242.
6. Live: `stripeStatus` says live payments are ready (else `setupPayments` first, SKILL.md step 3). With the founder's yes: `promoteApp` "shop", and a "Shop" link on the website to its live address. Product photos are documents and go live with it.

## Orders

The founder works at <shop>/admin: orders newest first, the address, "Mark shipped" with an optional tracking link (the buyer gets an email), "Cancel" (gives the stock back; the refund is separate). `queryAppDb` app "shop" (env production):

```sql
SELECT no, email, name, items, total, currency, status, created_at FROM orders ORDER BY no DESC LIMIT 50
SELECT no, email, status FROM orders WHERE status IN ('paid', 'awaiting') ORDER BY no
SELECT product, SUM(qty) AS taken FROM reserved WHERE until IS NULL GROUP BY product
```

Status: awaiting (a bank payment that takes days; the stock is held), paid (ship it), shipped, cancelled. `oversold` 1 means it was paid after its checkout's hold ran out and the stock went to someone else: the founder makes another or refunds it. Restocking: raise that product's `stock` by the new pieces (it counts every piece ever put up for sale), `deployApp`, test, `promoteApp`. Prices and products change the same way; give a sold product's id to nothing else.

## apps/shop/config.js

```js
// The shop's settings and products. Change them with the founder, then deployApp.
export default {
  shop: "Acme Ceramics",
  // Who may open /admin (the orders), lowercase; the order emails go to notify
  admins: ["founder@example.com"],
  notify: "founder@example.com",
  from: "Acme Ceramics <hello@example.com>",
  currency: "eur",
  // The founder's own goods. id: short, never reused. amount: cents, what the buyer pays.
  // stock: every piece ever put up for sale (raise it to restock); null: made to order
  products: [
    { id: "mug", name: "Stoneware mug", description: "Handmade, 300 ml.", amount: 2400, image: "/images/mug.jpg", stock: 12 }
  ],
  maxPerProduct: 10,
  // Where you ship (two-letter country codes) and how; amounts in cents, days are working days
  countries: ["NL", "BE", "DE"],
  shipping: [
    { name: "Standard", amount: 695, minDays: 2, maxDays: 4 },
    { name: "Pick up at the studio", amount: 0 }
  ],
  priceNote: "", // the founder's words, e.g. "Prices include 21% VAT."
  shipsIn: "We ship within 2 working days.",
  legal: { terms: "", refunds: "" } // the website's /terms and /refunds addresses
};
```

## apps/shop/openpolsia.json

```json
{ "email": true, "auth": { "google": true }, "stripe": { "webhook": "/stripe/webhook", "events": ["checkout.session.completed", "checkout.session.async_payment_succeeded", "checkout.session.async_payment_failed", "checkout.session.expired"] } }
```

## apps/shop/lib.js

```js
// The shop's helpers: escaping, money, the page, same-site forms, Stripe's API and its signature, email.
import config from "./config.js";

export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const money = (cents) => (cents / 100).toFixed(2) + " " + config.currency.toUpperCase();
export const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
export const itemsText = (items) => items.map((i) => `${i.qty} x ${i.name} (${money(i.amount)})`).join("\n");

export function page(title, body, status = 200, refresh) {
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${refresh ? `<meta http-equiv="refresh" content="${refresh}">` : ""}<title>${esc(title)}</title><meta property="og:title" content="${esc(title)}">
<style>body{font:17px/1.5 system-ui,sans-serif;max-width:46em;margin:2em auto;padding:0 1em;color:#222}.p{display:flex;gap:1em;align-items:center;border-bottom:1px solid #eee;padding:.8em 0}.p img{width:96px;height:96px;object-fit:cover;border-radius:6px}.p div{flex:1}input[type=number]{width:4em;font:inherit;padding:.3em}button{font:inherit;padding:.6em 1.4em;border:0;border-radius:6px;background:#222;color:#fff;cursor:pointer}small,.muted{color:#666}table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:.4em;border-bottom:1px solid #eee;vertical-align:top}</style>
<body>${body}</body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html;charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-frame-options": "DENY" } });
}

export function sameSite(request, url) {
  const origin = request.headers.get("origin");
  if (origin) return origin === url.origin;
  const site = request.headers.get("sec-fetch-site");
  return !site || site === "same-origin";
}

export async function stripe(env, method, path, params) {
  const res = await fetch("https://" + env.STRIPE_API_HOST + path, {
    method,
    headers: { Authorization: "Bearer " + env.STRIPE_KEY, ...(params ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
    body: params ? new URLSearchParams(params) : undefined
  });
  return res.json().catch(() => ({}));
}

// Stripe-Signature: t=<time>,v1=<HMAC-SHA256 of "<time>.<body>">, at most 5 minutes old
export async function stripeSigned(body, header, secret) {
  const parts = String(header || "").split(",").map((p) => p.split("="));
  const t = parts.find(([k]) => k === "t")?.[1];
  if (!secret || !t || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  for (const [k, v] of parts) {
    if (k === "v1" && /^[0-9a-f]{64}$/.test(v) && (await crypto.subtle.verify("HMAC", key, Uint8Array.from(v.match(/../g), (x) => parseInt(x, 16)), new TextEncoder().encode(t + "." + body)))) return true;
  }
  return false;
}

// One email with env.RESEND_KEY ("email": true); false when it failed (logged)
export async function sendEmail(env, mail, key) {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: "Bearer " + env.RESEND_KEY, "Content-Type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify({ from: config.from, ...mail })
  });
  if (!res.ok) console.error("email failed", key, res.status, (await res.text()).slice(0, 200));
  return res.ok;
}
```
