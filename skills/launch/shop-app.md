# A shop: the app's code

The shop's main file (shop.md has the steps and the other three). Copy it exactly.

## apps/shop/index.js

```js
// The shop: the catalogue (/), POST /checkout
// (quantities only; prices from config.js; stock held),
// Stripe Checkout, the webhook and /thanks
// (the order, the buyer's and the founder's email, once), and /admin for
// config.admins (mark shipped with a tracking link, cancel).
import { DurableObject } from "cloudflare:workers";
import { serveFiles, handleAuth, getUser } from "./__openpolsia.js";
import config from "./config.js";
import { esc, money, hex, itemsText, page, sameSite, stripe, stripeSigned, sendEmail } from "./lib.js";

const ADMINS = config.admins.map((a) => a.trim().toLowerCase());
const HOLD_MS = 40 * 60_000; // Stripe's checkout lasts 30 minutes; 10 more for its last payments
const CHECKOUTS_PER_VISITOR_DAY = 20;
const PRODUCTS = new Map(config.products.map((p) => [p.id, p]));
export class App extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS cart (id TEXT PRIMARY KEY, session_id TEXT UNIQUE, items TEXT NOT NULL, subtotal INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS reserved (cart TEXT NOT NULL, product TEXT NOT NULL, qty INTEGER NOT NULL, until INTEGER, PRIMARY KEY (cart, product));
CREATE TABLE IF NOT EXISTS orders (no INTEGER PRIMARY KEY AUTOINCREMENT, cart TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL, email TEXT, name TEXT, phone TEXT, address TEXT,
  items TEXT NOT NULL, subtotal INTEGER NOT NULL, shipping INTEGER NOT NULL DEFAULT 0, shipping_name TEXT, total INTEGER NOT NULL, currency TEXT NOT NULL,
  status TEXT NOT NULL, oversold INTEGER NOT NULL DEFAULT 0, tracking TEXT, buyer_emailed_at TEXT, notified_at TEXT, created_at TEXT NOT NULL, paid_at TEXT, shipped_at TEXT);
CREATE TABLE IF NOT EXISTS shop_limit (day TEXT NOT NULL, hash TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, hash));
CREATE TABLE IF NOT EXISTS shop_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    this.sql.exec("INSERT INTO shop_meta (key, value) VALUES ('salt', ?) ON CONFLICT(key) DO NOTHING", hex(crypto.getRandomValues(new Uint8Array(16))));
  }

  async fetch(request) {
    const url = new URL(request.url);
    const p = url.pathname;
    if (p === "/stripe/webhook" && request.method === "POST") return this.webhook(request);
    if (p === "/" && request.method === "GET") return this.home();
    if (p === "/checkout" && request.method === "POST") return this.checkout(request, url);
    if (p === "/thanks") return this.thanks(url);
    if (p === "/admin" || p.startsWith("/admin/") || p.startsWith("/auth/")) {
      const auth = await handleAuth(request, this.env, { name: config.shop, from: config.from, allowed: async (email) => ADMINS.includes(email) });
      if (auth) return auth;
      return this.admin(request, url);
    }
    return serveFiles(request);
  }

  // How many of a product are left: stock less what is sold or held now
  left(id, now = Date.now()) {
    const p = PRODUCTS.get(id);
    if (p.stock === null || p.stock === undefined) return Infinity;
    const taken = this.sql.exec("SELECT COALESCE(SUM(qty), 0) AS n FROM reserved WHERE product = ? AND (until IS NULL OR until > ?)", id, now).toArray()[0].n;
    return Math.max(0, p.stock - taken);
  }

  home(errors = "", status = 200) {
    const rows = config.products.map((p) => {
      const left = this.left(p.id);
      return `<div class="p">${p.image ? `<img src="${esc(p.image)}" alt="${esc(p.name)}">` : ""}<div><b>${esc(p.name)}</b><br>${esc(p.description || "")}<br>${money(p.amount)}${left === 0 ? " &middot; <b>sold out</b>" : left < 5 ? ` &middot; ${left} left` : ""}</div>
<label>${left === 0 ? "" : `<input type="number" name="qty_${esc(p.id)}" min="0" max="${Math.min(config.maxPerProduct, left)}" value="0" aria-label="How many ${esc(p.name)}">`}</label></div>`;
    }).join("");
    const ship = config.shipping.map((s) => `${esc(s.name)}: ${s.amount ? money(s.amount) : "free"}${s.maxDays ? ` (${s.minDays || 1}-${s.maxDays} working days)` : ""}`).join("<br>");
    const legal = [config.legal.terms && `<a href="${esc(config.legal.terms)}">Terms</a>`, config.legal.refunds && `<a href="${esc(config.legal.refunds)}">Returns and refunds</a>`].filter(Boolean).join(" &middot; ");
    return page(config.shop, `<h1>${esc(config.shop)}</h1>${errors ? `<p style="color:#b00">${errors}</p>` : ""}
<form method="post" action="/checkout">${rows}
<p><small>${esc(config.priceNote)}</small></p><p><b>Shipping</b> to ${config.countries.map(esc).join(", ")}<br>${ship}<br><small>${esc(config.shipsIn)} You choose the shipping and give your address in the next step.</small></p>
<p><button type="submit">Order and pay</button></p></form><p><small>${legal}</small></p>`, status);
  }

  async checkout(request, url) {
    if (!sameSite(request, url)) return page(config.shop, "<p>Please order from the shop's page.</p>", 403);
    const form = await request.formData();
    const items = [];
    for (const p of config.products) {
      const raw = String(form.get("qty_" + p.id) ?? "0").trim() || "0";
      if (!/^\d{1,3}$/.test(raw) || Number(raw) > config.maxPerProduct) return this.home(`Please choose between 0 and ${config.maxPerProduct} of ${esc(p.name)}.`, 400);
      if (Number(raw) > 0) items.push({ id: p.id, name: p.name, amount: p.amount, qty: Number(raw) });
    }
    if (!items.length) return this.home("Please choose at least one product.", 400);
    if (!(await this.allow(request))) return page(config.shop, "<p>Too many orders started from here today. Please try again tomorrow.</p>", 429);
    const id = hex(crypto.getRandomValues(new Uint8Array(12)));
    const now = Date.now();
    const subtotal = items.reduce((s, i) => s + i.amount * i.qty, 0);
    // Hold the stock in one transaction, so two buyers never get the last piece
    const short = this.ctx.storage.transactionSync(() => {
      for (const i of items) if (this.left(i.id, now) < i.qty) return i;
      this.sql.exec("INSERT INTO cart (id, items, subtotal, created_at) VALUES (?, ?, ?, ?)", id, JSON.stringify(items), subtotal, new Date(now).toISOString());
      for (const i of items) this.sql.exec("INSERT INTO reserved (cart, product, qty, until) VALUES (?, ?, ?, ?)", id, i.id, i.qty, now + HOLD_MS);
      return null;
    });
    if (short) return this.home(`Only ${this.left(short.id)} of ${esc(short.name)} left.`, 409);
    const params = {
      mode: "payment",
      "metadata[shop_cart]": id,
      expires_at: String(Math.floor(now / 1000) + 1800),
      success_url: url.origin + "/thanks?session_id={CHECKOUT_SESSION_ID}",
      cancel_url: url.origin + "/"
    };
    items.forEach((i, n) => {
      params[`line_items[${n}][quantity]`] = String(i.qty);
      params[`line_items[${n}][price_data][currency]`] = config.currency;
      params[`line_items[${n}][price_data][unit_amount]`] = String(i.amount);
      params[`line_items[${n}][price_data][product_data][name]`] = i.name;
    });
    config.countries.forEach((c, n) => (params[`shipping_address_collection[allowed_countries][${n}]`] = c));
    config.shipping.forEach((s, n) => {
      const k = `shipping_options[${n}][shipping_rate_data]`;
      Object.assign(params, { [`${k}[type]`]: "fixed_amount", [`${k}[display_name]`]: s.name, [`${k}[fixed_amount][amount]`]: String(s.amount), [`${k}[fixed_amount][currency]`]: config.currency });
      if (s.maxDays) Object.assign(params, { [`${k}[delivery_estimate][minimum][unit]`]: "business_day", [`${k}[delivery_estimate][minimum][value]`]: String(s.minDays || 1), [`${k}[delivery_estimate][maximum][unit]`]: "business_day", [`${k}[delivery_estimate][maximum][value]`]: String(s.maxDays) });
    });
    if (config.shipsIn) params["custom_text[submit][message]"] = config.shipsIn;
    const s = await stripe(this.env, "POST", "/v1/checkout/sessions", params);
    if (!s.url) {
      this.sql.exec("DELETE FROM reserved WHERE cart = ?", id);
      console.error("checkout failed", JSON.stringify(s.error || s).slice(0, 300));
      return page(config.shop, "<p>Checkout isn't available right now. Please try again in a minute.</p>", 502);
    }
    this.sql.exec("UPDATE cart SET session_id = ? WHERE id = ?", s.id, id);
    return Response.redirect(s.url, 303);
  }

  async allow(request) {
    const salt = this.sql.exec("SELECT value FROM shop_meta WHERE key = 'salt'").toArray()[0].value;
    const ip = request.headers.get("cf-connecting-ip") || "";
    const hash = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(salt + ip)))).slice(0, 32);
    const day = new Date().toISOString().slice(0, 10);
    this.sql.exec("DELETE FROM shop_limit WHERE day < ?", day);
    const n = this.sql.exec("INSERT INTO shop_limit (day, hash, n) VALUES (?, ?, 1) ON CONFLICT(day, hash) DO UPDATE SET n = n + 1 RETURNING n", day, hash).toArray()[0].n;
    return n <= CHECKOUTS_PER_VISITOR_DAY;
  }

  async webhook(request) {
    const body = await request.text();
    if (!(await stripeSigned(body, request.headers.get("stripe-signature"), this.env.STRIPE_WEBHOOK_SECRET))) return new Response("bad signature", { status: 400 });
    const event = JSON.parse(body);
    if (!String(event.type).startsWith("checkout.session.")) return new Response("ok");
    const ok = await this.settle(event.data.object, event.type === "checkout.session.async_payment_failed");
    // Stripe sends it again later when an email failed
    return ok ? new Response("ok") : new Response("email failed", { status: 500 });
  }

  // The buyer lands here after paying; the webhook may not be here yet
  async thanks(url) {
    const sid = url.searchParams.get("session_id") || "";
    const cart = /^cs_[A-Za-z0-9_]{1,250}$/.test(sid) && this.sql.exec("SELECT id FROM cart WHERE session_id = ?", sid).toArray()[0];
    if (!cart) return page(config.shop, "<p>Open this page from the checkout.</p>", 400);
    let order = this.sql.exec("SELECT * FROM orders WHERE cart = ?", cart.id).toArray()[0];
    if (!order || order.status === "awaiting") {
      await this.settle(await stripe(this.env, "GET", "/v1/checkout/sessions/" + sid), false);
      order = this.sql.exec("SELECT * FROM orders WHERE cart = ?", cart.id).toArray()[0];
    }
    if (!order) return page(config.shop, "<p>Your payment is being confirmed. This page reloads in a few seconds.</p>", 200, 5);
    if (order.status === "cancelled") return page(config.shop, "<p>This order was cancelled. Questions? Reply to your order email.</p>");
    const lines = JSON.parse(order.items).map((i) => `<li>${i.qty} x ${esc(i.name)}</li>`).join("");
    return page(config.shop, `<h1>Thank you!</h1><p>Order ${order.no}: ${order.status === "awaiting" ? "we ship as soon as your payment arrives." : esc(config.shipsIn)}</p><ul>${lines}</ul><p>Total ${money(order.total)}${order.shipping_name ? `, with ${esc(order.shipping_name)}` : ""}. ${order.buyer_emailed_at ? "We emailed you the details." : ""}</p><p><a href="/">Back to the shop</a></p>`);
  }

  // A checkout session from Stripe: the order, paid or awaiting, or the hold released
  async settle(s, failed) {
    const cart = s?.metadata?.shop_cart && this.sql.exec("SELECT * FROM cart WHERE id = ? AND session_id = ?", s.metadata.shop_cart, s.id).toArray()[0];
    if (!cart) return true;
    const now = new Date().toISOString();
    if (failed || s.status === "expired") {
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("DELETE FROM reserved WHERE cart = ?", cart.id);
        this.sql.exec("UPDATE orders SET status = 'cancelled' WHERE cart = ? AND status = 'awaiting'", cart.id);
      });
      return true;
    }
    if (s.status !== "complete") return true;
    const paid = s.payment_status === "paid" || s.payment_status === "no_payment_required";
    const ship = s.collected_information?.shipping_details || s.shipping_details || null;
    const shipping = s.shipping_cost?.amount_total ?? 0;
    const shippingName = (await this.shippingName(s)) || null;
    const items = JSON.parse(cart.items);
    this.ctx.storage.transactionSync(() => {
      // Once per checkout (Stripe sends events more than once); the numbers stay without gaps
      if (!this.sql.exec("SELECT 1 FROM orders WHERE cart = ?", cart.id).toArray().length) this.sql.exec(`INSERT INTO orders (cart, session_id, email, name, phone, address, items, subtotal, shipping, shipping_name, total, currency, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'awaiting', ?)`,
        cart.id, s.id, (s.customer_details?.email || "").toLowerCase() || null, ship?.name || s.customer_details?.name || null, s.customer_details?.phone || null,
        ship ? JSON.stringify(ship.address || {}) : null, cart.items, cart.subtotal, shipping, shippingName, s.amount_total ?? cart.subtotal + shipping, s.currency || config.currency, now);
      // Sold (or held for a bank payment): counted from now on, also when its hold had run out
      const at = Date.now();
      let oversold = false;
      for (const i of items) {
        const holds = this.sql.exec("SELECT 1 FROM reserved WHERE cart = ? AND product = ? AND (until IS NULL OR until > ?)", cart.id, i.id, at).toArray().length;
        if (!holds && this.left(i.id, at) < i.qty) oversold = true;
        this.sql.exec("INSERT INTO reserved (cart, product, qty, until) VALUES (?, ?, ?, NULL) ON CONFLICT(cart, product) DO UPDATE SET until = NULL", cart.id, i.id, i.qty);
      }
      if (oversold) this.sql.exec("UPDATE orders SET oversold = 1 WHERE cart = ?", cart.id);
      if (paid) this.sql.exec("UPDATE orders SET status = 'paid', paid_at = ? WHERE cart = ? AND status = 'awaiting'", now, cart.id);
    });
    if (!paid) return true;
    return this.emails(this.sql.exec("SELECT * FROM orders WHERE cart = ?", cart.id).toArray()[0]);
  }

  // The shipping option's name: the rate Stripe made from config.shipping
  async shippingName(s) {
    const rate = s.shipping_cost?.shipping_rate;
    if (!rate) return "";
    if (typeof rate === "object") return rate.display_name || "";
    const full = await stripe(this.env, "GET", `/v1/checkout/sessions/${s.id}?expand[]=shipping_cost.shipping_rate`);
    if (full?.shipping_cost?.shipping_rate?.display_name) return full.shipping_cost.shipping_rate.display_name;
    const same = config.shipping.filter((o) => o.amount === s.shipping_cost.amount_subtotal);
    return same.map((o) => o.name).join(" or ");
  }

  // Once each: the buyer's confirmation and the founder's order email. False: try again later
  async emails(o) {
    if (!this.env.RESEND_KEY) return console.error('Email is off: add "email": true to openpolsia.json'), true;
    const addr = o.address ? JSON.parse(o.address) : null;
    const address = addr ? [o.name, addr.line1, addr.line2, [addr.postal_code, addr.city].filter(Boolean).join(" "), addr.state, addr.country].filter(Boolean).join("\n") : "(no address)";
    const items = itemsText(JSON.parse(o.items));
    const sums = `Subtotal ${money(o.subtotal)}\nShipping${o.shipping_name ? ` (${o.shipping_name})` : ""} ${money(o.shipping)}\nTotal ${money(o.total)}`;
    let ok = true;
    for (const [col, to, subject, text] of [
      ["buyer_emailed_at", o.email, `Your order ${o.no} at ${config.shop}`, `Thank you for your order.\n\n${items}\n\n${sums}\n\nShipping to:\n${address}\n\n${config.shipsIn}\n${config.legal.refunds ? `Returns: ${config.legal.refunds}\n` : ""}Questions? Reply to this email.`],
      ["notified_at", config.notify, `New order ${o.no}: ${money(o.total)}`, `${items}\n\n${sums}\n\n${address}\n${o.email || ""}${o.phone ? "\n" + o.phone : ""}${o.oversold ? "\n\nOVERSOLD: paid after its hold ran out and the stock went to someone else." : ""}\n\nShip it, then mark it shipped at /admin.`]
    ]) {
      if (!to || o[col]) continue;
      if (!this.sql.exec(`UPDATE orders SET ${col} = ? WHERE no = ? AND ${col} IS NULL RETURNING no`, new Date().toISOString(), o.no).toArray().length) continue;
      if (!(await sendEmail(this.env, { to, ...(col === "notified_at" && o.email ? { reply_to: o.email } : {}), subject, text }, `shop-${col}-${o.no}`))) {
        ok = false;
        this.sql.exec(`UPDATE orders SET ${col} = NULL WHERE no = ?`, o.no);
      }
    }
    return ok;
  }

  async admin(request, url) {
    if (request.method === "POST" && !sameSite(request, url)) return page(config.shop, "<p>Please use the forms on this site.</p>", 403);
    // Checked on every request: an address taken out of admins is out at once
    const user = (await getUser(request, this.env))?.email;
    if (!user || !ADMINS.includes(user)) return Response.redirect(`${url.origin}/auth/login?next=%2Fadmin`, 303);
    if (request.method === "POST") {
      const form = await request.formData();
      const no = Number(form.get("no"));
      const o = this.sql.exec("SELECT * FROM orders WHERE no = ?", no).toArray()[0];
      if (!o) return page(config.shop, "<p>No such order.</p>", 404);
      if (url.pathname === "/admin/ship" && o.status === "paid") {
        const tracking = String(form.get("tracking") || "").trim();
        if (tracking && !/^https:\/\/[^\s<>"]{3,300}$/.test(tracking)) return page(config.shop, '<p>The tracking link starts with https://. <a href="/admin">Back</a></p>', 400);
        this.sql.exec("UPDATE orders SET status = 'shipped', shipped_at = ?, tracking = ? WHERE no = ?", new Date().toISOString(), tracking || null, no);
        if (this.env.RESEND_KEY && o.email) {
          const text = `${itemsText(JSON.parse(o.items))}\n\n${tracking ? `Track it: ${tracking}` : "It is on its way."}\n\nQuestions? Reply to this email.`;
          await sendEmail(this.env, { to: o.email, subject: `Your order ${no} is on its way`, text }, `shop-shipped-${no}`);
        }
      } else if (url.pathname === "/admin/cancel" && o.status !== "cancelled") {
        this.ctx.storage.transactionSync(() => {
          this.sql.exec("UPDATE orders SET status = 'cancelled' WHERE no = ?", no);
          this.sql.exec("DELETE FROM reserved WHERE cart = ?", o.cart);
        });
      }
      return Response.redirect(url.origin + "/admin", 303);
    }
    const orders = this.sql.exec("SELECT * FROM orders ORDER BY no DESC LIMIT 200").toArray();
    const rows = orders.map((o) => {
      const a = o.address ? JSON.parse(o.address) : {};
      const act = (path, label, extra = "") => `<form method="post" action="/admin/${path}"><input type="hidden" name="no" value="${o.no}">${extra}<button>${label}</button></form>`;
      return `<tr><td>${o.no}<br><small>${o.created_at.slice(0, 10)}</small></td><td>${esc(o.name)}<br><small>${esc(o.email)}</small><br><small>${esc([a.line1, a.line2, a.postal_code, a.city, a.country].filter(Boolean).join(", "))}</small></td>
<td>${esc(itemsText(JSON.parse(o.items))).replace(/\n/g, "<br>")}<br><small>${esc(o.shipping_name || "")} ${money(o.total)}</small></td><td><b>${o.status}</b>${o.oversold ? "<br><b>oversold</b>" : ""}${o.tracking ? `<br><a href="${esc(o.tracking)}">tracking</a>` : ""}</td>
<td>${o.status === "paid" ? act("ship", "Mark shipped", '<input name="tracking" placeholder="Tracking link (optional)"> ') : ""}${o.status !== "cancelled" ? act("cancel", "Cancel", "") : ""}</td></tr>`;
    }).join("");
    const stock = config.products.map((p) => `${esc(p.name)}: ${this.left(p.id) === Infinity ? "made to order" : this.left(p.id) + " left"}`).join(" &middot; ");
    return page(config.shop + ": orders", `<h1>Orders</h1><p class="muted">${stock}</p><table><tr><th>No</th><th>Buyer</th><th>Items</th><th>Status</th><th></th></tr>${rows}</table>${orders.length ? "" : "<p>No orders yet.</p>"}
<p><small>Cancel gives the stock back; refund the payment separately (in Stripe, or ask Claude: a live refund waits for your click).</small></p><form method="post" action="/auth/logout"><button>Sign out</button></form>`);
  }
}
```
