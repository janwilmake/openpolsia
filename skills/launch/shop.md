# A shop for physical goods

The founder's own goods (ceramics, prints, coffee, clothing they make or buy in to sell): a catalogue page with large photos, a page per product, sizes or colours with their own price and stock, checkout with Stripe Checkout on the company's own Stripe account (the address and the shipping option there), stock that is held during checkout and counted when paid, an order email to the buyer and one to the founder, and an orders page where the founder marks orders shipped (the buyer gets an email with the tracking link). The app "shop": config.js, openpolsia.json and lib.js below, index.js in shop-app.md. Copy them exactly; change only config.js (and the texts in index.js and lib.js when the shop isn't in English). A digital product is downloads.md instead.

Rules:

- Only goods the founder owns and sells themselves, shipped by them or their own carrier. OpenPolsia never buys, holds or resells goods. Nothing Stripe doesn't allow (https://stripe.com/legal/restricted-businesses: weapons, drugs, tobacco and the like): ask when in doubt.
- Products, prices, stock, shipping costs, delivery times and the price note (VAT) are the founder's: never invent or round them. Amounts are in cents, the price the buyer pays.
- The app reads prices from config.js only; the page's form sends quantities, never prices. Never change that.
- Shipping costs and delivery times show on the page before checkout; the button says "Order and pay"; the page links to the terms and the refund policy (legal.md). EU consumers can return goods within 14 days: never write that they can't.
- Refunds and cancelled orders are the founder's decision (a live refund waits for their click, payments.md).
- Worker app: needs a saved card with a monthly top-up or auto-recharge (`deployApp`'s paywall answer says how).

## Build and test

1. Ask the founder in one message: each product (name, one line, price, how many they have; none for made to order; sizes or colours: each with its own price and number), the photos (their own, one or more per product, the first is the one in the catalogue; make photos over about 1600 px wide smaller first when you have a shell, or the page is slow on a phone: `uploadFiles` or `uploadLink` to apps/shop/images/, or `writeFile` with fromUrl from their current shop), the countries they ship to, the shipping options with their prices and days, when orders ship, who gets the order emails and may open the orders page (their address from `whoami`), and whether prices include VAT (their words for the price note). Write the four files to apps/shop/ and fill in config.js (`brand`: the line from the company's "Brand" document). Photos matter most here: show them as they are, and never write that something is handmade, natural or one of a kind unless the founder says so. They also sell downloads: a second app, "downloads", linked from the website (downloads.md, with apps/downloads/ and "downloads" wherever it says apps/shop/ and "shop"). Downloads already in apps/shop/? Then the goods go in apps/goods/, app "goods": never both in one app.
2. The legal pages first when they aren't there (legal.md: terms, privacy, refunds with the goods variant, imprint); put their addresses in `legal`, and in `withdrawal` the refunds page's withdrawal text with the model form and the company's name, address and email (every order confirmation carries it). Neither may stay empty for real sales.
3. `deployApp` "shop". `testApp` "/" (the products, prices, shipping costs) and "/p/<id>" (a product's own page); a mistake in config.js makes every page fail, and `testApp`'s answer says which. `testAppWrite` POST /checkout with contentType application/x-www-form-urlencoded and body `qty_<id>=1` (for a product's id in config, or an option's id when it has options): a 303 to checkout.stripe.com. An empty order gives 400, more than in stock 409.
4. `testAppWrite` {app: "shop", type: "checkout.session.completed", synthetic: true}: the order is paid (a synthetic event has no address: "(no address)" is expected). `queryAppDb` env preview `SELECT no, email, items, total, status FROM orders`; `appLogs emails` env preview shows the buyer's and the founder's emails (the preview really sends them; test buyers with an example.com address: logged, not sent). `testApp` "/admin" gives a 303 to the sign-in (the founder signs in there).
5. `screenshotPage` app "shop" desktop and phone (the start-my-business skill's visual check), then show the founder the preview: they order once with card 4242 4242 4242 4242.
6. Live: `stripeStatus` says live payments are ready (else `setupPayments` first, SKILL.md step 3). With the founder's yes: `promoteApp` "shop", and a "Shop" link on the website to its live address. Product photos are documents and go live with it.

## Orders

The founder works at <shop>/admin: orders newest first, the address, "Mark shipped" with an optional tracking link (the buyer gets an email), "Cancel" for a paid order not shipped yet (gives the stock back; the refund is separate). A buyer who goes back from Stripe frees their hold at once; each visitor holds at most 2 checkouts at a time. `queryAppDb` app "shop" (env production):

```sql
SELECT no, email, name, items, total, currency, status, created_at FROM orders ORDER BY no DESC LIMIT 50
SELECT no, email, status FROM orders WHERE status IN ('paid', 'awaiting') ORDER BY no
SELECT product, SUM(qty) AS taken FROM reserved WHERE until IS NULL GROUP BY product
```

Status: awaiting (a bank payment that takes days; the stock is held), paid (ship it), shipped, cancelled. `oversold` 1 means it was paid after its checkout's hold ran out and the stock went to someone else: the founder makes another or refunds it. Restocking: raise that product's `stock` by the new pieces (it counts every piece ever put up for sale), `deployApp`, test, `promoteApp` with the founder's yes. Prices and products change the same way; give a sold product's or option's id to nothing else.

## apps/shop/config.js

```js
// The shop's settings and products. Change them with the founder, then deployApp.
export default {
  shop: "Acme Ceramics",
  intro: "", // the founder's one or two lines under the name
  // The look: the line from the company's "Brand" document
  brand: { ink: "#1b1b1f", paper: "#ffffff", primary: "#1b1b1f", accent: "#e8b04a", font: "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif", logo: "", fontUrl: "" },
  // Who may open /admin (the orders), lowercase; the order emails go to notify
  admins: ["founder@example.com"],
  notify: "founder@example.com",
  from: "Acme Ceramics <hello@example.com>",
  currency: "eur",
  // The founder's own goods. id: short, never reused. amount: cents, what the buyer pays.
  // stock: every piece ever put up for sale (raise it to restock); null: made to order.
  // details: more text on the product's own page (optional).
  // options: sizes or colours, each with its own id (no id twice in this file), amount and stock; then none on the product
  products: [
    { id: "mug", name: "Stoneware mug", description: "Handmade, 300 ml.", details: "", amount: 2400, images: ["/images/mug.jpg"], stock: 12 },
    { id: "print", name: "Art print", description: "On 250 g paper.", images: ["/images/print.jpg"], options: [
      { id: "print-a4", name: "A4", amount: 1800, stock: 20 },
      { id: "print-a3", name: "A3", amount: 2600, stock: 10 }
    ] }
  ],
  maxPerProduct: 10,
  // Where you ship (two-letter country codes) and how; amounts in cents, days are working days
  countries: ["NL", "BE", "DE"],
  // At most 5 options (Stripe's limit)
  shipping: [
    { name: "Standard", amount: 695, minDays: 2, maxDays: 4 },
    { name: "Pick up at the studio", amount: 0 }
  ],
  priceNote: "", // the founder's words, e.g. "Prices include 21% VAT."
  shipsIn: "We ship within 2 working days.",
  // The website's legal pages (legal.md), linked under the shop; empty ones are left out
  legal: { "Terms": "", "Returns and refunds": "", "Privacy": "", "Imprint": "" },
  // In every order confirmation (EU: on paper or email, not only a link): the right of withdrawal from
  // the refunds page, the model withdrawal form, and the company's name, address and email (legal.md)
  withdrawal: ""
};
```

## apps/shop/openpolsia.json

```json
{ "email": true, "auth": true, "stripe": { "webhook": "/stripe/webhook", "events": ["checkout.session.completed", "checkout.session.async_payment_succeeded", "checkout.session.async_payment_failed", "checkout.session.expired"] } }
```

## apps/shop/lib.js

```js
// The shop's helpers: escaping, money, the page, same-site forms, Stripe's API and its signature, email, the visitor.
import config from "./config.js";

export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const UNIT = /^(bif|clp|djf|gnf|jpy|kmf|krw|mga|pyg|rwf|vnd|vuv|xaf|xof|xpf)$/i.test(config.currency) ? 1 : 100; // yen have no cents
export const money = (cents) => new Intl.NumberFormat("en", { style: "currency", currency: config.currency }).format(cents / UNIT);
export const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
export const itemsText = (items) => items.map((i) => `${i.qty} x ${i.name} (${money(i.amount)})`).join("\n");

// The look: config.js `brand`, checked so a typo can't break the page
const B = config.brand || {};
const color = (v, d) => (/^#[0-9a-f]{3,8}$/i.test(v || "") ? v : d);
const href = (v) => (/^(https:\/\/|\/(?!\/))[^\s"'<>()\\]*$/.test(v || "") ? v : "");
const FONT = href(/^https:/.test(B.fontUrl || "") ? B.fontUrl : "");
const CSS = `:root{--ink:${color(B.ink, "#1b1b1f")};--paper:${color(B.paper, "#ffffff")};--primary:${color(B.primary, "#1b1b1f")};--line:color-mix(in srgb,var(--ink) 15%,transparent)}
*{box-sizing:border-box}body{font:17px/1.5 ${/^[\w\s,'"-]{1,200}$/.test(B.font || "") ? B.font : "system-ui, sans-serif"};max-width:64em;margin:0 auto;padding:2em 1em;color:var(--ink);background:var(--paper)}a{color:inherit}h1{line-height:1.2;margin:.2em 0 .4em}.logo{display:block;max-height:56px;max-width:240px}
.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:2em 1em;margin:1.5em 0}@media(min-width:700px){.grid{grid-template-columns:repeat(3,minmax(0,1fr));gap:2.5em 1.75em}}.p>a{text-decoration:none}.p img,.photos img{display:block;width:100%;border-radius:8px}.p img{aspect-ratio:1;object-fit:cover;margin-bottom:.6em}
.row{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:.3em .8em;margin-top:.4em}.one{display:grid;gap:2em;margin:1em 0}@media(min-width:700px){.one{grid-template-columns:3fr 2fr}}.photos{display:grid;gap:1em;align-content:start}.err{color:#b00020}
input{font:inherit;color:inherit;background:none;border:1px solid var(--line);border-radius:6px;padding:.3em .5em}input[type=number]{width:4.2em}button{font:inherit;padding:.6em 1.4em;border:0;border-radius:6px;background:var(--primary);color:var(--paper);cursor:pointer}small,.muted{opacity:.7}table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:.4em;border-bottom:1px solid var(--line);vertical-align:top}`;
const LOGO = href(B.logo) ? `<a href="/"><img class="logo" src="${esc(B.logo)}" alt="${esc(config.shop)}"></a>` : "";

// For search and link previews: a description and the first photo
const meta = (url, text, photo) => (text ? `<meta name="description" content="${esc(text)}"><meta property="og:description" content="${esc(text)}">` : "") + (photo ? `<meta property="og:image" content="${esc(new URL(photo, url.origin))}">` : "");

export function page(title, body, status = 200, refresh, head = "") {
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${refresh ? `<meta http-equiv="refresh" content="${refresh}">` : ""}<title>${esc(title)}</title><meta property="og:title" content="${esc(title)}">${head}
${FONT ? `<link rel="stylesheet" href="${esc(FONT)}">` : ""}<style>${CSS}</style>
<body>${body}</body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html;charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-frame-options": "DENY" } });
}

// What can be ordered: a product, or each of its options (a size, a colour) with its own id, price and stock
const itemsOf = (p) => (p.options ? p.options.map((o) => ({ ...o, label: o.name, name: `${p.name}, ${o.name}` })) : [p]);
export const ITEMS = config.products.flatMap(itemsOf);
const photos = (p) => [].concat(p.images || p.image || []).map((i) => (/^(\/|https?:|data:)/.test(i) ? i : "/" + i));

// A product's price, what is left(id) and how many: one line, or one per option
const choose = (p, left, value) => itemsOf(p).map((i) => {
  const n = left(i.id);
  return `<div class="row"><span>${i.label ? esc(i.label) + " &middot; " : ""}${money(i.amount)}${n === 0 ? " &middot; <b>sold out</b>" : n < 5 ? ` &middot; ${n} left` : ""}</span>${n === 0 ? "" : `<input type="number" name="qty_${esc(i.id)}" min="0" max="${Math.min(config.maxPerProduct, n)}" value="${value}" aria-label="How many ${esc(i.name)}">`}</div>`;
}).join("");

// Under every order form: the price note, shipping costs and times, the button, the legal pages
const orderFoot = () => {
  const ship = config.shipping.map((s) => `${esc(s.name)}: ${s.amount ? money(s.amount) : "free"}${s.maxDays ? ` (${s.minDays || 1}-${s.maxDays} working days)` : ""}`).join("<br>");
  const legal = Object.entries(config.legal).filter(([, u]) => u).map(([k, u]) => `<a href="${esc(u)}">${esc(k)}</a>`).join(" &middot; ");
  return `<p><small>${esc(config.priceNote)}</small></p><p><b>Shipping</b> to ${config.countries.map(esc).join(", ")}<br>${ship}<br><small>${esc(config.shipsIn)} You choose the shipping and give your address in the next step.</small></p>
<p><button type="submit">Order and pay</button></p><p><small>${legal}</small></p>`;
};

export function homePage(url, left, errors, status) {
  const cards = config.products.map((p) => `<div class="p"><a href="/p/${encodeURIComponent(p.id)}">${photos(p)[0] ? `<img src="${esc(photos(p)[0])}" alt="${esc(p.name)}" loading="lazy">` : ""}<b>${esc(p.name)}</b></a><br>${esc(p.description || "")}${choose(p, left, 0)}</div>`).join("\n");
  return page(config.shop, `${LOGO}<h1>${esc(config.shop)}</h1>${config.intro ? `<p>${esc(config.intro)}</p>` : ""}${errors ? `<p class="err">${errors}</p>` : ""}
<form method="post" action="/checkout"><div class="grid">${cards}</div>${orderFoot()}</form>`, status, undefined, meta(url, config.intro, config.products.flatMap(photos)[0]));
}

// One product: all its photos, its details and its own order form
export function productPage(url, left, id) {
  const p = config.products.find((x) => encodeURIComponent(x.id) === id);
  if (!p) return page(config.shop, '<p>This product is not in the shop (any more).</p><p><a href="/">To the shop</a></p>', 404);
  return page(`${p.name} | ${config.shop}`, `${LOGO}<p><a href="/">&larr; ${esc(config.shop)}</a></p><div class="one"><div class="photos">${photos(p).map((i) => `<img src="${esc(i)}" alt="${esc(p.name)}">`).join("")}</div>
<form method="post" action="/checkout"><h1>${esc(p.name)}</h1><p>${esc(p.description || "")}</p>${p.details ? `<p>${esc(p.details).replace(/\n/g, "<br>")}</p>` : ""}${choose(p, left, p.options ? 0 : 1)}${orderFoot()}<p><small>More than one thing? <a href="/">Order from the shop's page</a>.</small></p></form></div>`, 200, undefined, meta(url, p.description, photos(p)[0]));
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

// One email with env.RESEND_KEY ("email": true); false when it failed and is worth trying again (logged)
export async function sendEmail(env, mail, key) {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: "Bearer " + env.RESEND_KEY, "Content-Type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify({ from: config.from, ...mail })
  });
  if (!res.ok) console.error("email failed", key, res.status, (await res.text()).slice(0, 200));
  return res.ok || res.status === 422; // 422: the address is refused for good (suppressed, invalid)
}

// The visitor: a salted hash of the address (an IPv6 address by its /64)
export async function visitorHash(salt, request) {
  let ip = request.headers.get("cf-connecting-ip") || "";
  if (ip.includes(":")) ip = ip.split(":").slice(0, 4).join(":");
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(salt + ip)))).slice(0, 32);
}

// The shipping option's name: the rate Stripe made from config.shipping
export async function shippingName(env, s, options) {
  const rate = s.shipping_cost?.shipping_rate;
  if (!rate) return "";
  if (typeof rate === "object") return rate.display_name || "";
  const full = await stripe(env, "GET", `/v1/checkout/sessions/${s.id}?expand[]=shipping_cost.shipping_rate`);
  if (full?.shipping_cost?.shipping_rate?.display_name) return full.shipping_cost.shipping_rate.display_name;
  return options.filter((o) => o.amount === s.shipping_cost.amount_subtotal).map((o) => o.name).join(" or ");
}

// An order's two emails: [column, to, subject, text] for the buyer and for the founder
export function orderEmails(o) {
  const addr = o.address ? JSON.parse(o.address) : null;
  const address = addr ? [o.name, addr.line1, addr.line2, [addr.postal_code, addr.city].filter(Boolean).join(" "), addr.state, addr.country].filter(Boolean).join("\n") : "(no address)";
  const items = itemsText(JSON.parse(o.items));
  const sums = `Subtotal ${money(o.subtotal)}\nShipping${o.shipping_name ? ` (${o.shipping_name})` : ""} ${money(o.shipping)}\nTotal ${money(o.total)}`;
  return [
    ["buyer_emailed_at", o.email, `Your order ${o.no} at ${config.shop}`, `Thank you for your order.\n\n${items}\n\n${sums}\n\nShipping to:\n${address}\n\n${config.shipsIn}\n\n${config.withdrawal ? config.withdrawal + "\n\n" : ""}Questions? Reply to this email.`],
    ["notified_at", config.notify, `New order ${o.no}: ${money(o.total)}`, `${items}\n\n${sums}\n\n${address}\n${o.email || ""}${o.phone ? "\n" + o.phone : ""}${o.oversold ? "\n\nOVERSOLD: paid after its hold ran out and the stock went to someone else." : ""}\n\nShip it, then mark it shipped at /admin.`]
  ];
}
```
